/**
 * Compact Anyway — a compaction backend that reaches a token budget by construction.
 *
 * It is `dsh-compaction-basic` plus a convergence planner: instead of shadowing the
 * oldest history and hoping the result fits, every attempt prices the whole surface
 * against the *destination* model's capacity, reserves the prompt that is about to
 * enter the step, and picks the least destructive contiguous span that lands inside
 * the budget — protecting the opening brief and the recent tail first, and only
 * digesting them when nothing else can. When history cannot possibly fit, it still
 * lands the largest available reduction and reports the reachable floor rather than
 * throwing, so a model switch is never blocked by compaction itself.
 *
 * It is also `summaryAnyway`: the route that writes the summary is chosen per pass from
 * a list of admissible routes and learned liveness, never required to be the route some
 * earlier turn happened to use. A tunnel that closed after those turns cannot make the
 * summary unwritable — the pass asks the destination first, then the session's own route,
 * then the profile's delegate, then whatever the profile allow-lists, and a route that
 * refused goes on a short cooldown instead of eating every later attempt.
 *
 * Everything policy-related lives in `planner.js`, which is pure arithmetic and can
 * be tested without a session.
 *
 * @module dsh-compact-anyway
 *
 * Entry filename is load-bearing: the host caches an imported entry module for the
 * life of the process, and a failed import stays cached, so shipping a new entry
 * specifier is how a code edit reaches a running app without a restart.
 */

import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import z from '@deepseek-ai/schemastery'
import { budgetOf, normalisePolicy, planCompactAnyway } from './planner.js'
import { classifySummarizerFailure, mergeCandidates, orderSummarizerRoutes, routeKey } from './routes.js'

/**
 * Settings schema: the shipped backend's fields, so a profile keeps setting
 * `headroomTokens` or `summarizationModel` exactly as before, plus this engine's
 * `compactAnyway` policy block.
 *
 * It is written out rather than derived: schemastery objects here expose neither
 * `extend` nor `fields`, so there is nothing to extend in place. If anything about the
 * schema construction goes wrong, the plugin still loads on the shipped fields and the
 * policy simply keeps its defaults — a settings-page problem must never be a
 * compaction outage.
 */
function buildConfig() {
  try {
    // Plain ranges on purpose: the shipped schema style here is `z.number().step(1).min(n)`,
    // and `normalisePolicy` already rejects any ratio outside [0,1), so the settings page
    // does not need a second, less certain validator to hold the line.
    const integer = (min) => z.number().step(1).min(min)
    const fraction = () => z.number()
    const modelPolicy = z.object({
      provider: z.string().required(),
      model: z.string().required(),
      thresholdRatio: fraction(),
      headroomTokens: integer(0),
      retainRatio: fraction(),
      retainTokens: integer(0),
      summarizationProvider: z.string(),
      summarizationModel: z.string(),
      maxTokens: integer(1),
      compactionRetries: integer(0),
      maxOverflowRetries: integer(0),
    })
    const anyway = z.object({
      thresholdRatio: fraction(),
      headroomRatio: fraction(),
      epsilonRatio: fraction(),
      reserveRatio: fraction(),
      goalRatio: fraction(),
      headKeepRatio: fraction(),
      headKeepMinRatio: fraction(),
      headKeepMinTokens: integer(0),
      tailKeepRatio: fraction(),
      tailKeepMinRatio: fraction(),
      tailKeepMinTokens: integer(0),
      summaryRatio: fraction(),
      summaryMaxRatio: fraction(),
      summaryMinTokens: integer(0),
      summaryMaxTokens: integer(0),
      maxPasses: integer(1),
      maxOverflowRetries: integer(0),
      allowHeadDigest: z.boolean(),
      landMaxOnUnfit: z.boolean(),
      automatic: z.boolean(),
      summarizerPrefer: z.string(),
      summarizerAllowList: z.array(z.string()),
      summarizerCooldownMs: integer(0),
      summarizerAttempts: integer(1),
    })
    return z.object({
      thresholdRatio: fraction(),
      headroomTokens: integer(0),
      retainRatio: fraction(),
      retainTokens: integer(0),
      summarizationProvider: z.string(),
      summarizationModel: z.string(),
      maxTokens: integer(1),
      compactionRetries: integer(0),
      maxOverflowRetries: integer(0),
      modelPolicies: z.array(modelPolicy),
      auto: z.boolean(),
      compactAnyway: anyway,
    })
  } catch {
    return BasicCompactionEngine.Config
  }
}

/**
 * The header a step on a newly selected route will request under. Mirrors the
 * shipped switch calculation so the destination's own output reservation and
 * reasoning effort survive, and its adapter defaults are dropped so the destination
 * adapter materializes its own.
 */
function switchedHeader(previous, selection) {
  if (previous === undefined) return undefined
  const config = { ...previous.config, ...selection }
  if (selection.reasoningEffort === undefined) delete config.reasoningEffort
  if (previous.adapterDefaults?.maxTokens === true) delete config.maxTokens
  const header = { ...previous, config }
  delete header.adapterDefaults
  return header
}

/** Output tokens one destination request reserves, or 0 when nothing is known. */
function reservedOutput(header, defaultMaxTokens) {
  if (header?.adapterDefaults?.maxTokens === true) return 0
  const caller = Number(header?.config?.maxTokens)
  if (Number.isFinite(caller) && caller > 0) return Math.floor(caller)
  const adapter = Number(defaultMaxTokens)
  return Number.isFinite(adapter) && adapter > 0 ? Math.floor(adapter) : 0
}

/** Read one token-estimate field across the shapes the meter may return. */
function estimateTokens(estimate) {
  if (estimate === undefined || estimate === null) return 0
  for (const key of ['tokens', 'totalTokens', 'promptTokens', 'estimate']) {
    const value = Number(estimate[key])
    if (Number.isFinite(value) && value >= 0) return Math.floor(value)
  }
  return 0
}

export class CompactAnywayEngine extends BasicCompactionEngine {
  /** Projected into the settings UI under the entry id `compact-anyway`. */
  static Config = buildConfig()

  /** The shipped dependencies, plus the tool registry for the read-only inspector. */
  static inject = [...BasicCompactionEngine.inject, 'tools']

  /** Whether the one-shot activation diagnostic has been emitted. */
  announced = false

  /** Per-agent summary cap consumed by the single summarization call this engine starts. */
  summaryCaps = new WeakMap()

  /** Per-agent route injected into the one summarization call this pass is making. */
  summaryRoutes = new WeakMap()

  /** Route key that last wrote a summary for a session; tried first on the next pass. */
  stickyRoutes = new WeakMap()

  /** Route key → epoch-ms until which a refusal keeps that route set aside. */
  routeCooldown = new Map()

  /** Plans landed by this engine, newest per session, for diagnostics and tuning. */
  lastReports = new WeakMap()

  constructor(ctx, config = {}) {
    // The shipped automatic listeners stay off: this class owns step pressure, the
    // model-switch check, and overflow recovery, so the head-protecting planner runs
    // before any oldest-first shadowing can swallow the opening brief.
    //
    // The policy block is lifted out before the base constructor sees the config: the
    // shipped backend validates its own config strictly and rejects unknown keys, and
    // schemastery materializes `default: {}` for every declared object field — so a
    // declared block would reach the base even when the profile sets nothing.
    const { compactAnyway, ...backendConfig } = config
    super(ctx, { ...backendConfig, auto: false })
    this.policy = normalisePolicy(compactAnyway ?? {})
    this.overflowRetries = new WeakMap()
    this.overflowAgents = new WeakMap()
    if (compactAnyway?.automatic !== false) this.registerAutomatic()
    this.registerPlanTool()
    this.registerSummaryTool()
  }

  /**
   * One line per realm, emitted on the first agent step this instance actually sees.
   * Reaching this line is itself the install check: it proves the realm the entry loaded
   * into receives `agent/pre-step`. The rest of the line names the seams — `provided`
   * means this engine owns the `compaction` seam here, `shadowed` means another backend
   * answers it first, which is what the takeover edit in `cordis.patch.yml` changes.
   *
   * A profile bundle cannot import the core to hook activation directly — only
   * `@deepseek-ai/*` packages are shared with the profile — so the diagnostic rides on
   * the first event instead, and the service seam is inherited from the base class.
   */
  announce() {
    if (this.announced) return
    this.announced = true
    this.ctx.logger.info(
      'compact-anyway: armed ('
      + `compaction ${this.ctx.get('compaction') === this ? 'provided here' : 'shadowed here'}, `
      + `tokenMeter ${this.ctx.get('tokenMeter') === undefined ? 'missing' : 'present'}, `
      + `pruner ${this.ctx.get('toolResultPruner') === undefined ? 'absent' : 'present'})`,
    )
  }

  /** Step pressure, the model-switch check, and provider-confirmed overflow recovery. */
  registerAutomatic() {
    const { ctx } = this
    ctx.on('agent/pre-step', async ({ agent, messages, signal, modelSelection }, next) => {
      this.announce()
      try {
        const report = await this.compactAnyway(agent, {
          selection: modelSelection,
          incoming: messages ?? [],
          signal,
        })
        this.lastReports.set(agent.session, report)
        if (report.status === 'fit' || report.status === 'unfit') {
          ctx.logger.info(`compact-anyway: ${report.summary}`)
        }
        if (report.status === 'unfit') ctx.logger.warn(`compact-anyway: ${report.summary}`)
      } catch (error) {
        // A failed guarantee must not cost the user their turn: the shipped overflow
        // recovery still runs if the real request then comes back too long.
        ctx.logger.warn(`compact-anyway: pass failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return next()
    })

    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetries.delete(agent)
    })

    // Mirror of the shipped recovery accounting: a delivered assistant message starts a fresh
    // overflow sequence even when tool calls carry the same turn into the next request, so a
    // long tool-running turn cannot burn the whole retry budget by itself.
    ctx.on('session/event', (session, event) => {
      if (event?.type !== 'assistant/message') return
      const agent = this.overflowAgents.get(session)
      if (agent !== undefined) this.overflowRetries.delete(agent)
    })

    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      // The literal is dsh-llm's CONTEXT_WINDOW_EXCEEDED_CODE (dsh-llm/src/error.ts:86); the
      // package exports it as a value and the profile realm resolves @deepseek-ai/* — but a
      // retry trigger is too load-bearing to trade for one less import.
      if (failure?.code !== 'CONTEXT_WINDOW_EXCEEDED' || signal.aborted) return next()
      this.overflowAgents.set(agent.session, agent)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= this.policy.maxOverflowRetries) return next()
      const generation = agent.session.surface.replaceGeneration
      try {
        const result = await this.compactIfNeeded(agent, 'context-overflow', signal)
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          this.overflowRetries.set(agent, retries + 1)
          if (result !== null) ctx.logger.info('compact-anyway: overflow recovery condensed history; retrying')
          return { kind: 'retry' }
        }
      } catch (error) {
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          ctx.logger.warn(`compact-anyway: overflow pass failed after durable progress: ${error.message}`)
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        ctx.logger.warn(`compact-anyway: overflow recovery failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return next()
    })
  }

  /**
   * Read-only planner inspector. It exists because the question a model switch raises
   * — "would the next compaction actually fit the model I am picking?" — was otherwise
   * answerable only by switching and failing. A session asks it about itself, on the
   * destination route it names, and gets the budget, the zones, every rung of the
   * sacrifice ladder and the reachable floor. It never compacts and never calls a
   * model, so it is safe to ask from a session that is already close to its window.
   */
  registerPlanTool() {
    const tools = this.ctx.get('tools')
    if (tools === undefined) return
    tools.register({
      name: 'compaction_plan',
      description: 'Show what the next compaction of THIS session would do against a destination model: the token budget, the protected zones, the sacrifice ladder, and whether the budget converges. Read-only — it compacts nothing and calls no model.',
      parameters: {
        type: 'object',
        properties: {
          provider: { type: 'string', description: 'Destination provider. Defaults to the provider this session is routed on.' },
          model: { type: 'string', description: 'Destination model. Omit to plan against the current route.' },
          incomingTokens: { type: 'number', description: 'Extra tokens to reserve for the next prompt, on top of what this session already holds.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', description: 'The plan: status, budget, the protected keeps, the candidate trace, and the reachable floor.' },
        render: (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: async (args, exec) => {
        const agent = exec.agent
        if (agent?.session === undefined) throw new Error('compaction_plan needs an agent session')
        const durable = agent.session.requestHeader()
        const provider = typeof args?.provider === 'string' && args.provider.length > 0
          ? args.provider
          : durable?.config?.provider
        const model = typeof args?.model === 'string' && args.model.length > 0
          ? args.model
          : durable?.config?.model
        return this.compactAnyway(agent, {
          selection: { provider, model },
          incoming: [],
          extraReserve: Number(args?.incomingTokens) || 0,
          signal: exec.signal,
          dryRun: true,
        })
      },
    })
  }

  /**
   * `summary_anyway` — write a summary checkpoint now, on whichever route can answer.
   *
   * This is the shape the whole plugin exists for: a session asks for a summary and gets
   * one, whatever provider, port or tunnel the earlier turns ran on. The opening brief
   * and the recent steps stay verbatim, the summary is capped to the destination budget,
   * and the report names the route that wrote it plus every route that refused and why.
   * `dryRun` answers the same question without writing.
   */
  registerSummaryTool() {
    const tools = this.ctx.get('tools')
    if (tools === undefined) return
    tools.register({
      name: 'summary_anyway',
      description: 'Write a summary checkpoint of THIS session now, using whichever summarization route can actually answer — independent of which provider, port or tunnel earlier turns used. The opening brief and the most recent steps stay verbatim, the summary is capped to the destination budget, and the result names the route that wrote it. Pass dryRun to see the plan without writing anything.',
      parameters: {
        type: 'object',
        properties: {
          provider: { type: 'string', description: 'Destination provider whose budget the summary must fit. Defaults to the provider this session is routed on.' },
          model: { type: 'string', description: 'Destination model. Omit to use the current route.' },
          dryRun: { type: 'boolean', description: 'Plan only and write nothing. Defaults to false: the summary is written.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', description: 'The report: status, which route wrote the summary, which refused and why, and the achieved pressure.' },
        render: (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: async (args, exec) => {
        const agent = exec.agent
        if (agent?.session === undefined) throw new Error('summary_anyway needs an agent session')
        const durable = agent.session.requestHeader()
        const provider = typeof args?.provider === 'string' && args.provider.length > 0 ? args.provider : durable?.config?.provider
        const model = typeof args?.model === 'string' && args.model.length > 0 ? args.model : durable?.config?.model
        const dryRun = args?.dryRun === true
        return this.compactAnyway(agent, {
          selection: { provider, model },
          incoming: [],
          signal: exec.signal,
          dryRun,
          // A requested summary is written even while the budget is comfortable: the point
          // of asking early is to choose what to lose instead of having the budget choose.
          force: !dryRun,
          source: 'summary_anyway',
        })
      },
    })
  }

  /**
   * Bring one agent's history inside the budget of the route it is about to use.
   *
   * @param agent - agent whose session surface is compacted.
   * @param options.selection - provider/model the next step will request under.
   * @param options.incoming - user messages entering that step, reserved verbatim.
   * @param options.signal - cancellation, forwarded to every summarization call.
   * @param options.header - optional pre-computed destination header.
   * @param options.dryRun - plan and return without landing anything.
   * @param options.force - summarize even while the budget is comfortable.
   * @param options.extraReserve - tokens to reserve on top of the measured prompt.
   * @returns a report with the final status, every pass, and the achieved pressure.
   */
  async compactAnyway(agent, { selection, incoming = [], signal, header, dryRun = false, extraReserve = 0, force = false } = {}) {
    const session = agent.session
    const durable = header ?? session.requestHeader()
    const started = Date.now()
    const skipped = (reason) => ({ status: 'skipped', reason, passes: [], startedAt: started })
    if (durable?.config?.provider === undefined || durable?.config?.model === undefined) {
      return skipped('the session has no durable routed request yet')
    }

    const target = selection === undefined ? durable : switchedHeader(durable, selection)
    const route = target.config
    let info
    try {
      info = await this.ctx.llm.resolveModelInfo(route.provider, route.model, signal)
    } catch (error) {
      return skipped(`destination ${route.provider}/${route.model} is not resolvable: ${error?.message ?? error}`)
    }
    const contextWindow = info?.context?.contextWindow
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
      return skipped(`destination ${route.provider}/${route.model} declares no contextWindow`)
    }

    const incomingTokens = this.measureIncoming(incoming)
    const budget = budgetOf({
      contextWindow,
      reservedOutputTokens: reservedOutput(target, info?.defaultMaxTokens),
      incomingTokens: incomingTokens + Math.max(0, Math.floor(extraReserve)),
      policy: this.policy,
    })

    const passes = []
    let status = 'noop'
    let summary = ''
    for (let pass = 0; pass < this.policy.maxPasses; pass += 1) {
      signal?.throwIfAborted()
      const pruner = this.ctx.get('toolResultPruner')
      if (pruner !== undefined && pass === 0) {
        try {
          pruner.pruneSession(session)
        } catch (error) {
          this.ctx.logger.warn(`compact-anyway: model-free prune failed: ${error?.message ?? error}`)
        }
      }

      // `force` applies to the requested pass only. A later pass re-plans against the
      // surface the first one left behind and compacts again only if the budget asks:
      // one requested summary writes one summary, not a cascade.
      const plan = this.planFor(agent, target, budget, force && pass === 0)
      if (dryRun) {
        return {
          dryRun: true,
          status: plan.status,
          route: `${route.provider}/${route.model}`,
          contextWindow,
          budget,
          plan,
        }
      }
      if (plan.status === 'noop') {
        if (pass === 0) return { status: 'noop', reason: plan.reason, passes, startedAt: started }
        status = 'fit'
        break
      }
      // Landing the widest reduction costs real context, so it is only worth paying for when
      // an almost-empty history could still host the destination. If the arithmetic floor —
      // the conversation envelope plus the smallest honest summary — already sits above the
      // target, no compaction can rescue this switch: the honest answer is to keep the
      // conversation intact and name the switch, not the compaction, as what cannot work.
      const floor = plan.envelopeFloorTokens
      const floorReachable = typeof floor !== 'number' || floor <= budget.target
      if (plan.status === 'unfit' && !(pass === 0 && this.policy.landMaxOnUnfit && plan.range !== null && floorReachable)) {
        status = 'unfit'
        summary = `cannot reach ${budget.target} tokens on ${route.provider}/${route.model}: ${plan.reason}`
          + (floorReachable || typeof floor !== 'number'
            ? ''
            : `; this agent needs at least ${floor} tokens of window, so switching to ${route.model} is what cannot work — history left untouched`)
        break
      }

      const candidates = await this.summarizerCandidates(agent, { target, plan, destinationWindow: contextWindow })
      if (candidates.ordered.length === 0) {
        status = 'unfit'
        summary = `no route can write this summary: ${candidates.rejected.map(entry => `${entry.route} — ${entry.why}`).join('; ')}`
        break
      }
      const landed = await this.land(agent, plan, candidates, signal)
      passes.push({
        pass,
        candidate: plan.candidate?.label ?? null,
        range: plan.range,
        shadowedTokens: plan.shadowedTokens,
        shadowedTokensActual: landed?.shadowedTokenCount,
        summaryCapTokens: plan.summaryCapTokens,
        summaryChars: landed?.summary?.reduce((total, block) => total + (block?.type === 'text' ? block.text.length : 0), 0),
        headKeptTokens: plan.headKeptTokens ?? 0,
        tailKeptTokens: plan.tailKeptTokens ?? 0,
        projectedTokens: plan.projectedTokens,
        committed: landed.committed,
        summarySeq: landed?.summarySeq,
        summaryRoute: landed.route,
        summaryRoutesTried: landed.tried,
        summaryRefusals: landed.failures,
      })
      if (!landed.committed) {
        status = passes.length === 1 ? 'failed' : status
        summary = landed.failures.length > 0
          ? `no summarization route answered: ${landed.failures.map(entry => `${entry.route} (${entry.kind})`).join(', ')}`
          : 'the compaction transaction refused this range'
        break
      }
      status = plan.status === 'unfit' ? 'unfit' : 'fit'
    }

    const achieved = this.measurePressure(agent, target)
    if (summary === '') {
      summary = status === 'fit'
        ? `${route.provider}/${route.model}: ${passes.reduce((total, one) => total + one.shadowedTokens, 0)} tokens shadowed in `
          + `${passes.length} pass${passes.length === 1 ? '' : 'es'}; request pressure ${passes[0]?.projectedTokens !== undefined ? achieved : 'unchanged'} of ${budget.target}`
        : `no reduction landed for ${route.provider}/${route.model}: ${summary || 'nothing safe to compact'}`
    }
    return {
      status,
      summary,
      passes,
      budget,
      achievedTokens: achieved,
      route: `${route.provider}/${route.model}`,
      startedAt: started,
      durationMs: Date.now() - started,
    }
  }

  /**
   * Price the surface against one destination header and hand the arithmetic to the
   * planner. The legal-cut arrays come from the shipped tool-pairing rules, so a cut
   * never separates an assistant tool call from its result.
   */
  planFor(agent, target, budget, force = false) {
    const session = agent.session
    const measurement = this.ctx.tokenMeter.measure(session, target)
    const priced = measurement.nodes
    if (priced.length === 0) {
      return { status: 'noop', reason: 'the surface is empty', measuredTokens: measurement.totalTokens }
    }
    const sequences = priced.map(node => node.seq)
    const surface = session.surface.nodes
    if (surface.length !== sequences.length || surface.some((seq, index) => seq !== sequences[index])) {
      throw new Error('compact-anyway: the token meter surface no longer matches the session surface')
    }
    const head = session.eventAt(sequences[0])
    const firstIdx = head?.type === 'system/message' ? 1 : 0
    const envelopeTokens = Math.max(0, measurement.totalTokens - measurement.surfaceTokens)
    // A requested summary has to be worth the call: at least 15 % of the conversation,
    // and never less than a couple of thousand tokens. The ladder trades keeps away
    // until it shadows that much, giving up the recent tail first and the opening brief
    // last, and reports rather than writes when even the widest span is too thin.
    const forceMinTokens = force === true
      ? Math.max(2048, Math.ceil(Math.max(0, measurement.surfaceTokens) * 0.15))
      : 0
    return planCompactAnyway({
      nodes: priced,
      firstIdx,
      totalTokens: measurement.totalTokens,
      budget,
      policy: this.policy,
      safeStart: sequences.map(seq => toolPairingBalancedBefore(session, seq)),
      safeEnd: sequences.map(seq => toolPairingBalancedAfter(session, seq)),
      envelopeTokens,
      force,
      forceMinTokens,
    })
  }

  /**
   * Which routes may write this summary, in failover order.
   *
   * None of these is *required* to be the route an earlier turn used. The destination
   * leads because it is the endpoint the next request has to reach anyway and the one the
   * user just picked; the session's own route and the profile's delegate follow as
   * alternates; allow-listed routes let a provider that is up cover a local tunnel that
   * died. Every candidate must be able to host the text it is asked to read, so a route
   * too small for the shadowed span is rejected before the call rather than failing in it.
   */
  async summarizerCandidates(agent, { target, plan, destinationWindow }) {
    const session = agent.session
    const durable = session.requestHeader()
    const requested = [{ provider: target.config.provider, model: target.config.model, source: 'destination', contextWindow: destinationWindow }]
    if (durable?.config?.provider !== undefined && durable?.config?.model !== undefined) {
      requested.push({ provider: durable.config.provider, model: durable.config.model, source: 'answered' })
    }
    if (this.config.summarizationProvider !== undefined && this.config.summarizationModel !== undefined) {
      requested.push({ provider: this.config.summarizationProvider, model: this.config.summarizationModel, source: 'configured' })
    }
    for (const entry of this.policy.summarizerAllowList) {
      const separator = entry.indexOf('/')
      if (separator <= 0 || separator === entry.length - 1) continue
      requested.push({ provider: entry.slice(0, separator), model: entry.slice(separator + 1), source: 'allowlist' })
    }
    const candidates = mergeCandidates(requested)
    for (const candidate of candidates) {
      if (Number.isFinite(candidate.contextWindow)) continue
      candidate.contextWindow = await this.routeWindow(candidate)
    }
    // The summarization request carries the shadowed span plus its own framing and the
    // output it is about to write; 15 % covers the framing the shipped replay adds.
    const hostTokens = Math.ceil(plan.shadowedTokens * 1.15) + plan.summaryCapTokens + 4096
    return orderSummarizerRoutes({
      candidates,
      hostTokens,
      preferred: this.policy.summarizerPrefer,
      sticky: this.stickyRoutes.get(session),
      cooling: this.routeCooldown,
    })
  }

  /** The window one route declares, or 0 when it resolves to nothing usable. */
  async routeWindow(route) {
    try {
      const info = await this.ctx.llm.resolveModelInfo(route.provider, route.model)
      const window = info?.context?.contextWindow
      return Number.isFinite(window) && window > 0 ? Math.floor(window) : 0
    } catch {
      return 0
    }
  }

  /**
   * Land one planned range, letting any admissible route write the summary.
   *
   * Each candidate is its own transaction attempt. The shipped backend commits only after
   * the summary came back smaller than the span it replaces, so a route that refused
   * mid-call leaves the history exactly as it was and the next route is asked about the
   * same range. A refusal earns a cooldown, because the usual cause is a closed local
   * port, and asking it again on every pass would spend the whole attempt budget on one
   * endpoint that is not there.
   */
  async land(agent, plan, candidates, signal) {
    if (plan.range === null) return { committed: false, route: null, tried: [], failures: [] }
    const failures = []
    const tried = []
    const attempts = Math.min(this.policy.summarizerAttempts, candidates.ordered.length)
    for (let index = 0; index < attempts; index += 1) {
      const route = candidates.ordered[index]
      const key = routeKey(route)
      signal?.throwIfAborted()
      this.summaryCaps.set(agent, plan.summaryCapTokens)
      this.summaryRoutes.set(agent, route)
      tried.push(key)
      try {
        const result = await this.compactRegion(plan.range.startSeq, plan.range.endSeq, agent, signal)
        if (result === undefined || result === null) return { committed: false, route: null, tried, failures }
        this.routeCooldown.delete(key)
        this.stickyRoutes.set(agent.session, key)
        if (index > 0) {
          this.ctx.logger.info(`compact-anyway: summary written by ${key} after ${index} refusal(s): ${failures.map(entry => `${entry.route}=${entry.kind}`).join(', ')}`)
        }
        return { ...result, committed: true, route: key, attempts: index + 1, tried, failures }
      } catch (error) {
        const kind = classifySummarizerFailure(error)
        if (kind === 'aborted') throw error
        this.routeCooldown.set(key, Date.now() + this.policy.summarizerCooldownMs)
        failures.push({ route: key, kind, message: error instanceof Error ? error.message : String(error) })
        this.ctx.logger.warn(`compact-anyway: ${key} could not write the summary (${kind}); ${Math.max(0, attempts - index - 1)} candidate(s) left`)
      } finally {
        this.summaryCaps.delete(agent)
        this.summaryRoutes.delete(agent)
      }
    }
    return { committed: false, route: null, tried, failures }
  }

  /** Current request pressure under one destination header, or 0 when unmeasurable. */
  measurePressure(agent, target) {
    try {
      return this.ctx.tokenMeter.measure(agent.session, target).totalTokens
    } catch {
      return 0
    }
  }

  /** Tokens the prompt entering this step will occupy, priced on the destination route. */
  measureIncoming(messages) {
    let total = 0
    for (const message of messages) {
      try {
        total += estimateTokens(this.ctx.tokenMeter.estimateMessage(message))
      } catch {
        // An unpriceable message must not block the pass; the reserve ratio still
        // keeps an unmeasured margin for it.
        continue
      }
    }
    return total
  }

  /**
   * The shipped one-shot summarizer, steered by this pass: the summary budget as a hard
   * output cap, and the route this pass picked as the summarization route.
   *
   * The cap is what makes the plan's arithmetic true — a summary that cannot exceed its
   * budget cannot break the fit. The route is what makes the summary *reachable*: the
   * shipped choice is the profile's delegate or the route that answered last, and both
   * can be an endpoint that no longer exists, which is exactly when a summary is needed
   * most. Swapping the config reference around one serialized transaction is safe, and
   * `modelPolicies` is emptied so no per-model override quietly re-points the call.
   */
  async summarize(input, agent, signal) {
    const cap = this.summaryCaps.get(agent)
    const route = this.summaryRoutes.get(agent)
    if ((cap === undefined || cap <= 0) && route === undefined) return super.summarize(input, agent, signal)
    const preserved = this.config
    this.config = {
      ...preserved,
      ...(cap !== undefined && cap > 0 ? { maxTokens: cap } : {}),
      ...(route === undefined ? {} : { summarizationProvider: route.provider, summarizationModel: route.model }),
      modelPolicies: [],
    }
    try {
      return await super.summarize(input, agent, signal)
    } finally {
      this.config = preserved
    }
  }
}

export default CompactAnywayEngine

export { budgetOf, normalisePolicy, planCompactAnyway } from './planner.js'
export { classifySummarizerFailure, mergeCandidates, orderSummarizerRoutes } from './routes.js'
