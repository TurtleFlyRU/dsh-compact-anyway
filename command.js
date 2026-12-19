/**
 * `/compactAnyway` argument policy.
 *
 * Pure string parsing, no imports, no DSH. It lives apart from the engine because a slash
 * command is the one entry point where a typo is cheap for the typist and expensive for the
 * session: an unrecognised argument must not quietly become "compact whatever you like".
 * Anything the parser does not understand is reported as usage, before any model is called
 * and before anything is written.
 *
 * Grammar, order-free:
 *
 *   /compactAnyway                       force a summary now, on the current route
 *   /compactAnyway dry                   plan only, write nothing
 *   /compactAnyway <provider>/<model>    fit the budget of the model you are about to switch to
 *
 * @module compact-anyway/command
 */

/** One-line help, reused verbatim in the command result so the GUI shows it in place. */
export const COMPACT_ANYWAY_USAGE = 'Usage: /compactAnyway [provider/model] [dry] — no arguments forces a summary now on the current route'

/** Accepted spellings of "do not write anything". */
const DRY_TOKENS = new Set(['dry', 'dry-run', 'plan', '--dry-run', '-n', '-dry'])

/**
 * Parse the raw argument text of one invocation.
 *
 * Model and provider identifiers keep their case — they are looked up verbatim — while the
 * `dry` flag is matched case-insensitively. A route keeps everything after the first `/` as
 * the model, because model ids themselves may contain slashes.
 *
 * @param raw - `invocation.rawInput`, or anything: non-strings mean "no arguments".
 * @returns `{ ok, dryRun, selection, unknown, usage }`; when `ok` is false, nothing must run.
 */
export function parseCompactAnywayInput(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  const base = { ok: true, dryRun: false, selection: null, unknown: [], usage: COMPACT_ANYWAY_USAGE }
  if (text.length === 0) return base

  let dryRun = false
  let selection = null
  const unknown = []
  for (const token of text.split(/\s+/)) {
    if (token.length === 0) continue
    if (DRY_TOKENS.has(token.toLowerCase())) {
      dryRun = true
      continue
    }
    if (selection === null && token.includes('/')) {
      const split = token.indexOf('/')
      const provider = token.slice(0, split)
      const model = token.slice(split + 1)
      if (provider.length > 0 && model.length > 0) {
        selection = { provider, model }
        continue
      }
    }
    unknown.push(token)
  }

  return { ...base, ok: unknown.length === 0, dryRun, selection, unknown }
}
