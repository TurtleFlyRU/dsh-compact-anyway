/**
 * Compact Anyway — which route is allowed to write this summary.
 *
 * A session's history carries the memory of every route it has used: the model that
 * last answered, the port its tunnel was on, the provider that was configured weeks
 * ago. The shipped summarizer asks that history ("summarize with the route that last
 * answered"), which makes the summary hostage to a tunnel that may be dead right now —
 * the failure is then not "compaction was not possible" but "compaction could not be
 * reached at all", and a model switch dies with it.
 *
 * This module makes the choice the other way round: the summary is written by whichever
 * admissible route can (a) host the text it has to read and (b) actually answer. Route
 * liveness is not guessed from configuration — it is learned from the attempt, and a
 * route that refused gets a cooldown so the next pass does not burn three more calls on
 * the same dead port.
 *
 * Pure: no DSH imports, no clock beyond an injected `now`, no I/O.
 *
 * @module compact-anyway/routes
 */

/** Failure classes, and whether another route is worth trying for that class. */
export const FAIL_OVER_CLASSES = Object.freeze(['unreachable', 'unauthorized', 'throttled', 'too-large', 'unknown'])

const TRANSPORT = /econnrefused|econnreset|etimedout|econnaborted|ehostunreach|enotfound|enetunreach|eaddrinuse|eaddrnotavail|socket hang up|fetch failed|unable to connect|could not connect|connection refused|connection closed|client is offline|network|dgram|tunnel/i
const UNAUTHORIZED = /unauthorized|forbidden|invalid (api )?key|authentication|permission denied|no credentials|403|401/
const THROTTLED = /429|too many requests|rate.?limit|quota|overloaded|server is busy|capacity/i
const TOO_LARGE = /context|maximum context|prompt is too long|input length|too many tokens|token limit|exceeds|reduce your prompt|413/

/**
 * Classify a summarization failure so the caller knows whether a different route could
 * help. Text matching is used because the transport layer wraps provider errors into
 * free-form messages; the classification is advisory — every class still fails over to
 * the next candidate, and only `aborted` stops the sequence.
 *
 * @param error - the thrown error, its cause chain included.
 * @returns one of `unreachable | unauthorized | throttled | too-large | unknown | aborted`.
 */
export function classifySummarizerFailure(error) {
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.aborted === true) return 'aborted'
  const text = [error?.code, error?.message, error?.cause?.code, error?.cause?.message, error?.cause?.name]
    .filter(value => typeof value === 'string' && value.length > 0)
    .join(' ')
    .toLowerCase()
  if (TRANSPORT.test(text)) return 'unreachable'
  if (UNAUTHORIZED.test(text)) return 'unauthorized'
  if (THROTTLED.test(text)) return 'throttled'
  if (TOO_LARGE.test(text)) return 'too-large'
  return 'unknown'
}

/** Canonical key of a route. */
export const routeKey = (route) => `${route.provider}/${route.model}`

/**
 * Order the routes that may write this summary, and explain every exclusion.
 *
 * A candidate survives only if its window can host the text the summarizer must read.
 * A route in cooldown is set aside — unless that would leave nothing, because a tunnel
 * that comes back later must be usable again without a restart.
 *
 * @param input.candidates - `[{ provider, model, contextWindow, source }]`, already deduplicated.
 * @param input.hostTokens - tokens the summarization request has to carry.
 * @param input.preferred - `'destination' | 'answered' | 'configured'`: which source leads.
 * @param input.sticky - route key that answered last for this session, tried first when admissible.
 * @param input.cooling - Map of route key → epoch-ms until which the route refused.
 * @param input.now - injectable clock.
 * @returns `{ ordered, rejected }` — `ordered` is the failover sequence, `rejected` says why
 *   each excluded route was excluded.
 */
export function orderSummarizerRoutes({
  candidates,
  hostTokens,
  preferred = 'destination',
  sticky,
  cooling,
  now = Date.now(),
}) {
  const order = { destination: 0, answered: 1, configured: 2, allowlist: 3 }
  const priority = { destination: 0, answered: 1, configured: 2 }
  const lead = priority[preferred] ?? 0
  const rejected = []
  const usable = []
  const cooled = []
  for (const candidate of candidates) {
    const key = routeKey(candidate)
    const window = Number(candidate.contextWindow)
    if (!Number.isFinite(window) || window <= 0) {
      rejected.push({ route: key, source: candidate.source, why: 'no contextWindow is declared for this model' })
      continue
    }
    if (window < hostTokens) {
      rejected.push({
        route: key,
        source: candidate.source,
        why: `its ${window}-token window cannot host ${hostTokens} tokens of text to summarize`,
      })
      continue
    }
    const until = cooling instanceof Map ? cooling.get(key) : undefined
    if (typeof until === 'number' && until > now) {
      cooled.push({ ...candidate, rank: rank(candidate, key, sticky, lead, order) })
      continue
    }
    usable.push({ ...candidate, rank: rank(candidate, key, sticky, lead, order) })
  }
  // A cooldown is a preference, not a veto: if every admissible route is cooling, use them
  // anyway in preference order — the tunnel may well have been restarted since it refused.
  const pool = usable.length > 0 ? usable : cooled
  if (usable.length === 0) {
    for (const candidate of cooled) {
      rejected.push({ route: routeKey(candidate), source: candidate.source, why: `recently refused; cooldown would end at ${new Date(cooling.get(routeKey(candidate))).toISOString()}` })
    }
  }
  pool.sort((a, b) => a.rank - b.rank || b.contextWindow - a.contextWindow || routeKey(a).localeCompare(routeKey(b)))
  return { ordered: pool, rejected }
}

function rank(candidate, key, sticky, lead, order) {
  if (sticky !== undefined && sticky === key) return -1
  const base = order[candidate.source] ?? 9
  // The preferred source goes first; everything else keeps its source order behind it.
  return base === lead ? 0 : base + 1
}

/**
 * Merge candidate routes coming from different sources, first occurrence wins so the
 * caller controls precedence, and one route never costs two attempts.
 */
export function mergeCandidates(sources) {
  const seen = new Set()
  const merged = []
  for (const candidate of sources) {
    if (candidate?.provider === undefined || candidate?.model === undefined) continue
    const key = routeKey(candidate)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(candidate)
  }
  return merged
}
