# Changelog

All numbers in these entries were observed on the author's own DSH profile, not estimated.

## 0.3.7

**Documentation only — no code change.** The README is rewritten as a plain user guide: what it is, the two
problems it removes, install, and how to run the `/compactAnyway` cases and the two tools, with a short config
table. The full design (convergence argument, complete config reference, live verification log, the DSH seams it
relies on, boundaries) moved verbatim into `docs/DETAIL.md`, which now ships in the release tarball. Suite unchanged
at 75 assertions; this version exists so the published release assets carry the current README and detail doc.

## 0.3.6

**A `noop` now says why.** The most common reason a fresh plan returns `noop: surface too small` is not a
refusal — it is that some other compactor already shrank the history moments earlier. Observed live in a
stuck chat: `/compactAnyway dry` at 13:02 was followed by DSH's own pressure compactor (`compaction/*` events
carrying a `conductor-*` source id) which collapsed 144 items / ~90 639 tokens at 13:03–13:04, so the next
command at 13:05 correctly found nothing to compact — but reported only "surface too small", which read like
a failure. The engine now reads the newest committed `compaction/summary` event from the session log (public
`session.ownEvents()`, no private imports) and, on a `noop`, appends who did it, how much, and when:
`history was already compacted (144 items, ~90639 tokens) on <provider>/<model> at 13:04 by DSH's automatic
compactor; nothing left to compact`. The full prior-compaction object is also carried in the dry-run report as
`recentCompaction`. Automatic (`conductor-*`) and command (`cmd-*`, possibly an earlier `/compactAnyway`) runs
are labeled distinctly. Suite unchanged at 75 assertions.

## 0.3.5

**The out-of-turn command path no longer imports a TypeScript source file.** 0.3.3 reached the manual
bracket by lazily importing `@deepseek-ai/dsh-compaction-basic/src/region.ts`. That specifier resolves in
`pnpm dev` but **not** in the installed desktop runtime: Node refuses to strip types for files under
`node_modules`, so `/compactAnyway` failed with
`Stripping types is currently unsupported for files under node_modules`. The compiled backend keeps
`compactSurfaceRegion` private — it is not exported from `lib/index.js` or the seam package — so a
subclass cannot call it directly either. The command now uses the **public** contract instead: it calls
the inherited `compactNow(agent, signal)`, which *is* the seam's out-of-turn entry (`ManualCompactAgentContext`
— it synchronously starts an idle task, selects a useful balanced range itself, and writes the standalone
`compaction/start`/`end` pair with `owner: null`). The per-route summary cap is not forced on that path
(the backend may shadow a larger span than the plan, so a plan-sized cap could force an over-short summary
and a shrink refusal); only the summarization *route* is steered there, which is what makes the call
reachable. The in-turn paths (tool, automatic pre-step) still land the exact planned span with its cap.
Verified: the plugin loads clean (`Config` status `schema`) and the command reaches destination resolution
and reporting instead of the type-stripping crash. Suite unchanged at 75 assertions.

## 0.3.4

**A no-argument `/compactAnyway` now targets the model selected in the chat *right now*.** It used to take
its destination from the session's durable request header, which lags a switch: after the user picks a new
model in the GUI, the header still names the previous route until a matching request is recorded. Observed
in a stuck chat — every turn answered from one provider, the selection event seconds before the command had
already moved to another, yet the command reported `destination <old> is not resolvable`. The target is now
read from the agent loop's `modelSelection` projection (`pending ?? lastUsed`, the authoritative "which model
is this conversation on"), falling back to the header only when that projection has no selection yet. No list
of candidate routes and no live-route search: one source of truth, as requested. An explicit
`provider/model` argument still overrides it, and `dry` writes nothing.

## 0.3.3

Two command-path fixes, both found by reading the real session logs of a stuck chat rather than
guessing from the truncated GUI line.

**The slash command ran out-of-turn and was reaching the wrong transaction.** A `/compactAnyway`
executes between turns — after `turn/end`, before the next `turn/start`. The engine had been landing
its range through the inherited open-turn bracket (`owner: 'current-turn'`), which throws "no open
turn" when there is no turn to enclose, *before* any summarization call. That surfaced as a misleading
`no summarization route answered: … (unknown)` with no `llm/request` in the log between the command's
start and end. The command now runs the **manual** bracket (`owner: null`, wrapped in
`agent.runMaintenance`), exactly as the shipped `/compact` does, which needs a *closed* turn — what a
command has. The tool and the automatic pre-step still run inside a turn and keep the open-turn bracket.
Observed after the fix: the same command no longer reports `(unknown)`; it proceeds to resolve the
destination and reports its real state.

**A durable route naming an unregistered provider now falls back instead of dead-ending.** A no-argument
command takes its target from the session's durable route, which can still name a provider the user
switched away from. When that provider has no adapter (`no adapter registered for provider "xolotl"`,
observed verbatim), the command previously returned `skipped`. It now falls back to the route that last
**actually answered** — the same projection the shipped summarizer consults, deliberately not the request
header, which after a bad switch names the dead route while this still reports the model that really
replied — and says so: `target <dead> is not resolvable; compacting for the last answered route
<live> instead`. A route the human named explicitly is never silently swapped. Transaction-level refusals
(agent busy, surface changed, durability) are also reported verbatim now rather than masked as a route
failure. (The 0.3.3 manual transaction was reached by a lazy source import; that approach is replaced in
0.3.5 — see above.) Suite unchanged at 75 assertions; the new paths are runtime-only and were verified
against live session logs.

## 0.3.0

`/compactAnyway` — a slash command that runs this engine directly, instead of reaching it through the
`compaction` seam.

The reason is architectural and it matters here. `/compact` resolves its backend through the seam, which
is correct design for a backend-agnostic command — and the reason a session that already existed when
this plugin loaded can keep using the backend its realm resolved earlier. Observed on the author's
profile: a manual `/compact` in a session whose durable route was a closed tunnel failed with
`connect ECONNREFUSED 127.0.0.1:<dead port>`, and the model switch behind it reported
`MODEL_SWITCH_COMPACTION_FAILED`, in a realm where this plugin was installed and active. A command that
calls `compactAnyway` on this instance does not care which backend the seam resolved: the failover, the
zones and the reported floor are reachable in exactly the session that is already stuck.

Arguments are parsed by a new pure module, `command.js`, with its own suite `command.test.mjs`: `dry`
(also `plan`, `dry-run`, `--dry-run`, `-n`) plans without writing, and `provider/model` re-plans the
budget against that window — so "will the model I am about to pick fit this history?" is answerable
before picking it. An argument the parser does not understand returns the usage line and touches
nothing: a mistyped flag can never mean "write". Route identifiers keep their case, and everything after
the first `/` belongs to the model, because model ids contain slashes.

Registration is name-defensive — `compactAnyway` first, then `compact-anyway`, each refusal logged
rather than fatal — because the automatic path and both tools must keep working even if a command
adapter rejects the name. Suite total is 75 assertions across three files, all runnable without DSH,
network or a model. At release time the command itself was covered by those tests and by installation;
typing it in a live session was the next check, and it reaches the same entry point that `summary_anyway`
was verified against in 0.2.0.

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
