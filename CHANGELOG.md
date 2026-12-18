# Changelog

All numbers in these entries were observed on the author's own DSH profile, not estimated.

## 0.2.1

Release hygiene, no behaviour change: descriptions, the verification log and the route tests no
longer name the local routes and ports of the author's machine. They use invented route labels
(`local-a`, `local-b`) and a dead-port placeholder, which say the same thing to a reader without
describing anyone's infrastructure. The plugin's behaviour, budgets, tools and configuration are
identical to 0.2.0.

## 0.2.0

The summary became reachable regardless of the session's route history, and `unfit` stopped
costing context it cannot save.

- **Route choice per pass** (`routes.js`). The summarization route is now selected per pass from
  an admissible list — destination, session route, configured delegate, profile allow-list —
  ordered by `summarizerPrefer`, with a sticky memory of the route that last answered and a
  cooldown for a route that refused. Previously the shipped choice applied: the delegate, else
  the route that last *answered*, which is a dead local port precisely when a summary is most
  needed.
- **Failover instead of a dead end.** A summarization failure is classified
  (`unreachable` / `unauthorized` / `throttled` / `too-large` / `aborted`); every class but
  `aborted` advances to the next candidate, and the pass report names each refused route with its
  class and message. `MODEL_SWITCH_COMPACTION_FAILED` had this shape: the whole compaction was
  unreachable because one tunnel in the session's history was gone.
- **`unfit` no longer burns context for an impossible switch.** The maximal reduction lands only
  when an almost-empty history could still host the destination; if the arithmetic floor is
  already above the target, history stays untouched and the report says the switch is what cannot
  work.
- **`summary_anyway` tool.** Write a summary checkpoint on request, on whichever route answers,
  with `dryRun` to plan first. A requested summary is written even while the budget is
  comfortable, and refuses to write when the shadowable span is below `15 %` of the conversation
  or 2048 tokens — a summary of a 900-token middle is noise with a checkpoint in front of it.
- **Overflow retry accounting** mirrors the shipped backend: a delivered assistant message starts
  a fresh retry sequence, so a long tool-running turn cannot exhaust the retry budget alone.
- Test suite split by module: `planner.test.mjs` (48) and `routes.test.mjs` (13), 61 assertions.
- Entry module renamed to `anyway.js`; `planner.js` and `routes.js` import nothing, so both are
  testable without DSH.

Verified live in 0.2.0: a requested summary with the delegate deliberately pointed at a route whose
port was not in the tunnel list and configured to lead — the refusal (`connect ECONNREFUSED
127.0.0.1:<dead port>`, classified `unreachable`) was recorded, the summary was written on the live
route through the shipped transaction (38 344 tokens shadowed, cap 4 601, 5 852 characters), and
history was never at risk.

## 0.1.0

Convergence by construction, and the first takeover of the `compaction` seam.

- **Budget priced on the destination**, not on the route that last answered: `contextWindow` and
  the output reservation come from `ctx.llm.resolveModelInfo` for the route the step is about to
  request under, and every keep and cap is a share of that budget. Absolute policy fields are
  ceilings only, so a 32k route and a 262k route are not treated identically.
- **Reserved incoming prompt.** The prompt entering the step is measured on the destination route
  and subtracted before planning, plus a `reserveRatio` margin.
- **Three zones and a finite ladder.** Opening brief (head 12 %), sacrificial middle, recent tail
  (30 %); the ladder gives up the tail first (`1 → 0.6 → 0.25 → 0`), then the head
  (`0.5 → 0.25`), and the last rung may digest the opening brief unless `allowHeadDigest: false`.
  Monotone by construction, so the first rung that fits is the least destructive one.
- **Hard summary cap.** The summarization call's `maxTokens` equals the summary budget the plan
  assumed, which is what removes the shrink-retry loop.
- **A reported floor instead of a thrown error.** When no rung fits, the largest legal reduction
  still lands and the report names the reachable floor next to the arithmetic floor
  (`envelope_min + summary_min + reserve`) — before any model call rather than after a failed one.
- **Amortized aim** (`goalRatio: 0.5`): land comfortably rather than barely under the threshold,
  so the next step boundary does not immediately ask again.
- **`compaction_plan` tool**: read-only, no model call, safe to ask from a session already near its
  window.
- Takeover mechanism documented: `compaction` is a one-implementation-per-context seam, so the
  shipped row is declared `disabled` rather than shadowed; `dsh-command-compact`'s hard dependency
  on the seam makes a clean recompose the proof of ownership.

Verified live in 0.1.0: with `thresholdRatio` temporarily at `0.55`, the author's own session
crossed pressure and compacted at its own step boundaries — measured surface 165 465 → 81 407
tokens, summaries landing through the shipped `compactRegion` transaction, no lost turn.

## Known limits carried by both versions

- The middle is summarized in one pass; map-reduce over a middle too large for the summarizer's own
  window is not implemented.
- The plan is reported and logged, not persisted as a durable `compaction/plan` event, so decisions
  are not reconstructible from the session log alone.
- The provider-confirmed overflow branch has not been exercised by a real 4xx overflow.
- The takeover is profile-wide: with `compaction-basic` disabled, every session in the profile,
  including `/compact`, resolves the seam here.
