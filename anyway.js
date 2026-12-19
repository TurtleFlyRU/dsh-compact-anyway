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
import { parseCompactAnywayInput } from './command.js'

/**
 * `ManualCompactionError.code` values the shared transaction throws for reasons a different
 * summarization route cannot remedy. They come from `@deepseek-ai/dsh-compaction`; matching on
 * the code string (not `instanceof`) keeps this correct even though the manual bracket is reached
 * through the package's source export, which is a second module instance with its own class object.
 */
const MANUAL_CODES = new Set(['busy', 'changed', 'persistence', 'commit', 'cancelled', 'summary'])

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

/**
 * One human line describing the compaction that already ran, for a `noop` report. Distinguishes DSH's
 * own pressure compactor (`conductor-*`) from a slash command (`cmd-*`, possibly an earlier run of this
 * one) so the reader sees who shrank the history, how much, and when.
 */
function formatPriorCompaction(info) {
  const parts = []
  if (Number.isFinite(info.items)) parts.push(`${info.items} items`)
  if (Number.isFinite(info.tokens)) parts.push(`~${info.tokens} tokens`)
  const what = parts.join(', ')
  const who = /^conductor-/.test(String(info.source ?? ''))
    ? 'DSH\'s automatic compactor'
    : /^cmd-/.test(String(info.source ?? '')) ? 'a command (possibly an earlier /compactAnyway)' : String(info.source ?? 'an earlier run')
  const when = Number.isFinite(info.time) ? new Date(info.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null
  const where = info.provider !== undefined && info.model !== undefined ? ` on ${info.provider}/${info.model}` : ''
  return `history was already compacted${what.length > 0 ? ` (${what})` : ''}${where} at ${when ?? 'an earlier time'} by ${who}; nothing left to compact`
}

export class CompactAnywayEngine extends BasicCompactionEngine {
  /** Projected into the settings UI under the entry id `compact-anyway`. */
  static Config = buildConfig()

  /** The shipped dependencies, plus the tool registry for the read-only inspector. */
  static inject = [...BasicCompactionEngine.inject, 'tools', 'commands']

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
    this.registerCompactCommand()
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
   * `/compactAnyway` — the human entry point that always runs *this* engine.
   *
   * `/compact` goes through the `compaction` seam, which is the right design for a backend
   * command and also its one weakness here: a realm keeps the backend it resolved that seam
   * against, so a session that existed before this plugin loaded can keep compacting the old
   * way until the process recomposes. This command bypasses the seam and calls `compactAnyway`
   * on this instance, so the failover, the zones and the reported floor are reachable in a
   * session that is already stuck on a dead summarization route — which is the case the whole
   * plugin exists for.
   *
   * Registration follows the adapter's drain pattern so a summary in flight finishes before the
   * realm goes away, and it tries the requested name first: an adapter that validates command
   * names may prefer the dashed form, and a refused name must never take the plugin down with
   * it, because the automatic path and the two tools do not depend on this one.
   */
  registerCompactCommand() {
    const commands = this.ctx.get('commands')
    if (commands === undefined) return
    const self = this
    this.ctx.effect(function* () {
      const active = new Set()
      // Drain before teardown, in the composite's LIFO order, so no invocation is mid-summary
      // while the realm is being taken apart.
      yield async () => { await Promise.allSettled([...active]) }
      const handler = (invocation) => {
        const operation = self.runCompactCommand(invocation)
        active.add(operation)
        const retire = () => { active.delete(operation) }
        // Both branches retire without rethrowing, so the observer cannot become an unhandled
        // mirror of a rejection the command handler already turns into an error result.
        void operation.then(retire, retire)
        return operation
      }
      const description = 'Force a Compact Anyway summary that fits the target window'
      let disposer = null
      for (const name of ['compactAnyway', 'compact-anyway']) {
        try {
          disposer = commands.register({ definitionId: 'dsh-compact-anyway', name, description, handler })
          self.ctx.logger.info(`compact-anyway: /${name} registered, seam-independent`)
          break
        } catch (error) {
          self.ctx.logger.warn(`compact-anyway: command name /${name} refused: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (disposer === null) {
        self.ctx.logger.warn('compact-anyway: no command name was accepted; the engine still runs automatically and its tools remain available')
      }
      yield disposer ?? (() => {})
    }, 'compact-anyway command lifecycle')
  }

  /**
   * One `/compactAnyway` invocation: parse, run, turn the report into a human result.
   *
   * An argument the parser does not understand returns usage without touching the session, so
   * a mistyped flag cannot mean "write". `dry` returns the plan and writes nothing. A route
   * argument re-plans against *that* window, which is what makes "will the model I am about to
   * pick fit?" answerable before picking it.
   *
   * @param invocation - `{ agent, rawInput, signal, commandId }` from the command adapter.
   * @returns a command result whose `text` carries the engine's own one-line outcome.
   */
  async runCompactCommand(invocation) {
    const parsed = parseCompactAnywayInput(invocation.rawInput)
    if (!parsed.ok) {
      return {
        kind: 'error',
        text: `${parsed.usage}${parsed.unknown.length > 0 ? ` — not understood: ${parsed.unknown.join(', ')}` : ''}`,
      }
    }
    const agent = invocation.agent
    if (agent?.session === undefined) return { kind: 'error', text: 'This session has no routed history to summarize yet.' }
    try {
      const report = await this.compactAnyway(agent, {
        selection: parsed.selection ?? undefined,
        incoming: [],
        signal: invocation.signal,
        dryRun: parsed.dryRun,
        // A typed command is an explicit request: like `summary_anyway` it summarizes even while
        // the budget is comfortable, because asking early is how you choose what to lose.
        force: !parsed.dryRun,
        source: 'command',
      })
      const detail = report.summary ?? report.reason ?? report.status
      const refused = report.status === 'failed' || report.status === 'unfit' || report.status === 'skipped'
      const landed = (report.passes ?? []).find(pass => pass.summarySeq !== undefined)
      // When the durable route named an unregistered provider, the engine compacted for the last
      // answered route instead; surface that substitution so the human knows which window was used.
      const note = report.targetNote === undefined ? '' : ` — ${report.targetNote}`
      // Name a prior compaction so a `noop` reads as "history is already small because it was just
      // compacted", not as a refusal. Only add it when it actually explains the result (a no-op), to
      // keep real compaction reports uncluttered.
      const prior = report.recentCompaction === undefined || report.status !== 'noop'
        ? '' : ` — ${formatPriorCompaction(report.recentCompaction)}`
      return {
        kind: refused ? 'error' : 'success',
        text: `/compactAnyway ${report.status}${parsed.dryRun ? ' (planned, nothing written)' : ''}: ${detail}${note}${prior}`,
        sourceEventSeq: landed?.summarySeq,
      }
    } catch (error) {
      if (invocation.signal?.aborted === true) return { kind: 'error', text: 'Compact Anyway cancelled.' }
      throw error
    }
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
   * @param options.source - caller kind; `'command'` selects the out-of-turn manual bracket in `land`.
   * @returns a report with the final status, every pass, and the achieved pressure.
   */
  async compactAnyway(agent, { selection, incoming = [], signal, header, dryRun = false, extraReserve = 0, force = false, source = 'auto', targetNote } = {}) {
    const session = agent.session
    const durable = header ?? session.requestHeader()
    const started = Date.now()
    const skipped = (reason) => ({ status: 'skipped', reason, passes: [], startedAt: started })
    if (durable?.config?.provider === undefined || durable?.config?.model === undefined) {
      return skipped('the session has no durable routed request yet')
    }

    const target = selection === undefined ? durable : switchedHeader(durable, selection)
    const route = target.config
    // A no-argument command compacts for the route the chat has selected *right now*, which is the
    // model-selection projection's current choice (`pending ?? lastUsed`) — not the durable request
    // header. After a switch those differ: the header still names the previous route (possibly one
    // that no longer exists) until a matching request is recorded, while the projection already
    // holds the model the user just picked. Using the header is what made `/compactAnyway` target a
    // dead provider seconds after switching to a live one. A `provider/model` argument overrides this.
    let effectiveSelection = selection
    let resolved = await this.resolveTarget(route, signal)
    if (selection === undefined) {
      const current = this.currentSelection(agent)
      if (current !== undefined && (current.provider !== route.provider || current.model !== route.model)) {
        const altHeader = switchedHeader(durable, current)
        const altResolved = await this.resolveTarget(current, signal)
        if (altResolved !== undefined) {
          const note = `compacting for the currently selected route ${current.provider}/${current.model}`
            + (route.provider !== current.provider || route.model !== current.model
              ? ` (the last request used ${route.provider}/${route.model})` : '')
          this.ctx.logger.info(`compact-anyway: ${note}`)
          return this.compactAnyway(agent, { selection: current, incoming, signal, header: altHeader ?? header, dryRun, extraReserve, force, source, targetNote: note })
        }
      }
    }
    if (resolved === undefined) {
      return skipped(`destination ${route.provider}/${route.model} is not resolvable or declares no context window`)
    }
    const { info, contextWindow } = resolved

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
    // A prior compaction (often DSH's own pressure compactor) is the most common reason a fresh plan
    // comes back `noop`. Read it once so both the dry report and the real report can name it.
    const recentCompaction = this.recentCompaction(session)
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
          ...(recentCompaction === undefined ? {} : { recentCompaction }),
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
      // A command runs between turns (after `turn/end`, before the next `turn/start`), where an
      // open-turn bracket has no turn to enclose. The tool and the automatic pre-step run inside a
      // turn and keep the open-turn bracket. `source` decides which transaction `land` opens.
      const landed = await this.land(agent, plan, candidates, signal, source === 'command')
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
        summary = landed.transactionCode !== undefined
          // A transaction refusal the agent state caused, not a route: report it verbatim so the
          // human sees "agent busy" or "surface changed" rather than a misleading route failure.
          ? `compaction ${landed.transactionCode}: ${landed.transactionMessage}`
          : landed.failures.length > 0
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
      ...targetNote === undefined ? {} : { targetNote },
      ...(recentCompaction === undefined ? {} : { recentCompaction }),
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
   * Resolve one route's model info and usable window, or `undefined` when it names no adapter
   * or declares no capacity. Kept separate from `routeWindow` because the compaction path needs
   * the full info (for the reserved-output default) as well as the window.
   */
  async resolveTarget(route, signal) {
    if (route?.provider === undefined || route?.model === undefined) return undefined
    let info
    try {
      info = await this.ctx.llm.resolveModelInfo(route.provider, route.model, signal)
    } catch {
      return undefined
    }
    const contextWindow = info?.context?.contextWindow
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined
    return { info, contextWindow: Math.floor(contextWindow) }
  }

  /**
   * The route the chat has selected right now, read from the agent loop's `modelSelection`
   * projection: its current choice is `pending ?? lastUsed`. This is the authoritative "which model
   * is this conversation on" and it updates the instant the user switches, before any request header
   * is recorded — which is why a no-argument command must target it rather than the durable header.
   * Returns `undefined` when the projection has neither a pending nor a used selection yet (a brand
   * new session), leaving the caller to fall back to the header.
   */
  currentSelection(agent) {
    try {
      // The projection is registered by the agent loop under this key; reading it by key avoids
      // importing another package's projection definition. It returns `{ lastUsed, pending }`.
      const state = this.ctx.sessionProjections.stateOf(agent.session, 'modelSelection')
      const current = state?.pending ?? state?.lastUsed
      if (typeof current?.provider === 'string' && current.provider.length > 0
        && typeof current?.model === 'string' && current.model.length > 0) {
        return { provider: current.provider, model: current.model }
      }
    } catch {
      // No projection (or an older runtime without it): the caller keeps the durable header as target.
    }
    return undefined
  }

  /**
   * The most recent completed compaction recorded in this session's log, if any.
   *
   * A `noop` plan is easy to misread as "the plugin refused" when the real reason is that some other
   * compactor — usually DSH's own pressure compactor, whose events carry a `conductor-*` source id —
   * already shrank the history moments before the command ran. Surfacing that last run turns an
   * opaque `noop: surface too small` into "the surface is small because N items (~T tokens) were just
   * compacted at <time> by <source>". Reads only committed events through the public session view, so
   * it works identically for a dry run and a real pass.
   *
   * @returns `{ time, source, provider, model, items, tokens }` for the newest `compaction/summary`,
   *   or `undefined` when the log has none (a never-compacted session) or reading it fails.
   */
  recentCompaction(session) {
    try {
      let latest = null
      for (const event of session.ownEvents()) {
        if (event?.type !== 'compaction/summary') continue
        const data = event.data ?? {}
        const items = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.length : undefined
        latest = {
          time: typeof event.time === 'number' ? event.time : null,
          // `conductor-*` is DSH's automatic compactor; a `cmd-*` id is a slash command (possibly this one).
          source: typeof data.sourceCommandId === 'string' && data.sourceCommandId.length > 0 ? data.sourceCommandId : 'automatic',
          ...typeof data.provider === 'string' && typeof data.model === 'string' ? { provider: data.provider, model: data.model } : {},
          ...(items === undefined ? {} : { items }),
          ...Number.isFinite(data.shadowedTokenCount) ? { tokens: Math.floor(data.shadowedTokenCount) } : {},
        }
      }
      return latest
    } catch {
      // A session that cannot enumerate events simply reports no prior compaction; the plan stands alone.
      return undefined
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
  /**
   * Land one planned range through the shared transaction, choosing the bracket by context.
   *
   * Two callers need two different transactions and only differ by whether a turn is open:
   * - inside a turn (the tool, the automatic pre-step) → `compactRegion`, an open-turn bracket;
   * - between turns (a slash command) → the manual bracket (`owner: null`), which requires no
   *   open turn and is wrapped in `runMaintenance` so it waits for a quiet agent, exactly as the
   *   shipped `/compact` does. Reaching the range with the open-turn bracket from a command is what
   *   threw "no open turn" before any summarization call, surfacing as an `unknown` route refusal.
   *
   * @param manual - run the out-of-turn manual bracket; true only for the slash-command path.
   */
  async land(agent, plan, candidates, signal, manual = false) {
    if (plan.range === null) return { committed: false, route: null, tried: [], failures: [] }
    // The in-turn path lands exactly the planned span; the manual command path delegates the range to
    // the backend's own useful-range selection (it cannot be steered without a private import), so the
    // log names the plan only where it is actually honored.
    this.ctx.logger.info(manual
      ? `compact-anyway: manual out-of-turn compaction on [${candidates.ordered.map(entry => routeKey(entry)).join(', ')}] (range chosen by backend)`
      : `compact-anyway: landing range ${plan.range.startSeq}..${plan.range.endSeq} via open-turn bracket on [${candidates.ordered.map(entry => routeKey(entry)).join(', ')}]`)
    const failures = []
    const tried = []
    const attempts = Math.min(this.policy.summarizerAttempts, candidates.ordered.length)
    for (let index = 0; index < attempts; index += 1) {
      const route = candidates.ordered[index]
      const key = routeKey(route)
      signal?.throwIfAborted()
      // The planned summary cap only constrains the span this plugin selected (the in-turn path). On
      // the manual path the backend may shadow a larger span than the plan, so a cap sized for the
      // plan could force an over-short summary and a shrink refusal; there the backend keeps its own
      // default cap. The route is always steered, because that is what makes the call reachable.
      if (!manual) this.summaryCaps.set(agent, plan.summaryCapTokens)
      this.summaryRoutes.set(agent, route)
      tried.push(key)
      try {
        let result
        if (manual) {
          // Manual bracket, taken through the public seam method rather than a private source
          // import. `compactNow` is the contract's out-of-turn entry: it synchronously starts an idle
          // task (so the agent cannot wake mid-summary), selects a useful balanced range itself, and
          // writes the standalone `compaction/start`/`end` checkpoint pair with `owner: null`. The
          // shared transaction lives inside the compiled backend and is not exported, so a subclass
          // reaches it only this way — importing `.../src/region.ts` fails at runtime because Node
          // refuses to strip TypeScript under node_modules. The per-route cap and route set above are
          // read by `this.summarize`, which the inherited call invokes, so this pass still writes on
          // the chosen candidate with the planned summary size; only the range comes from the backend.
          result = await super.compactNow(agent, signal)
        } else {
          result = await this.compactRegion(plan.range.startSeq, plan.range.endSeq, agent, signal)
        }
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
        const message = error instanceof Error ? error.message : String(error)
        // A transaction-level refusal (agent busy, surface changed, durability failed, commit
        // refused) is not a route problem: another summarization route cannot fix it. Stop the
        // failover and report the real cause verbatim instead of masking it as "route answered no".
        const transactional = typeof error?.code === 'string' && MANUAL_CODES.has(error.code)
        if (transactional) {
          this.ctx.logger.warn(`compact-anyway: compaction transaction refused (${error.code}): ${message}`)
          return { committed: false, route: null, tried, failures, transactionCode: error.code, transactionMessage: message }
        }
        this.routeCooldown.set(key, Date.now() + this.policy.summarizerCooldownMs)
        failures.push({ route: key, kind, message })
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
