# Compact Anyway — technical detail

This is the deep reference. For "what is this / install / run", see [../README.md](../README.md).

## How it reaches the budget by construction

1. **Prices the destination, not the past.** `contextWindow` and the output reservation come from the
   adapter of the model this step is about to request under (`ctx.llm.resolveModelInfo`), so the numbers
   follow the target model. Every keep and cap is a share of that budget; absolute policy fields are
   ceilings only.
2. **Reserves what is arriving.** The prompt entering this step is measured on the destination route and
   subtracted up front, plus a `reserveRatio` margin for what cannot be measured yet. A plan that ignores
   the incoming prompt converges and then overflows.
3. **Plans three zones.** The opening brief (head), the sacrificial middle, the recent tail — the work
   whose artefacts the next step still needs. Defaults: head 12 %, tail 30 % of the target, each floor and
   ceiling expressed as a share of the same budget.
4. **Walks a finite sacrifice ladder.** Tail first (`1 → 0.6 → 0.25 → 0`), then head (`0.5 → 0.25`), and
   only the last rung lets the opening brief be digested — switchable off with `allowHeadDigest: false` for
   agents whose persona or constraints live in the first message.
5. **Caps the summary by force.** The summarization call's `maxTokens` equals the summary budget the plan
   assumed. A summary that cannot exceed its budget cannot invalidate the plan, which is why there is no
   shrink-retry loop.
6. **Chooses the summarization route per pass, and learns liveness.** Candidates: the destination, the
   session's own route, the configured delegate, then the profile allow-list, ordered by `summarizerPrefer`.
   A candidate whose window cannot host the text it must read is rejected before the call, not during it.
   Failures are classified; every class but cancellation advances to the next candidate, and a route that
   refused goes on a cooldown instead of eating every later attempt. The route that answered is remembered
   and tried first next time. A cooldown is a preference, not a veto: if every admissible route is cooling,
   they are tried anyway — a tunnel that came back must work without a restart.
7. **Reports a floor instead of failing — and does not pay for an impossible switch.** If no rung reaches the
   budget, the report names the reachable floor next to the arithmetic floor (`envelope_min + summary_min +
   reserve`), *before* any model call. The honest reading is *"this agent needs a window of at least N
   tokens"*. The maximal reduction is landed only when an almost-empty history could still host the
   destination; otherwise history stays untouched, because destroying a conversation to lose a switch that
   was never possible is the worst of both.

### Why it terminates

The ladder is a fixed list; each rung shadows a superset of the previous one, so the first rung that reaches
the budget is the least destructive and the search cannot cycle. The hard summary cap makes the projection
arithmetic rather than probabilistic. The route sequence is finite (`summarizerAttempts` over the ordered
candidates) and a refusal only shortens it. Provider-confirmed overflow recovery keeps its own counter and is
skipped entirely when the surface did not move.

## Command internals

A slash command executes **between turns** — after one turn ends and before the next begins. It therefore
compacts through the *manual* transaction (a standalone checkpoint pair reserved with `agent.runMaintenance`),
the same one `/compact` uses, rather than the open-turn bracket the tool and the automatic pre-step use inside a
turn. The command reaches that bracket through the **public** `compactNow` entry, not by importing the backend's
private transaction (which lives in a TypeScript source file Node will not load from `node_modules`). Both write
an identical durable summary; only the bracket differs, and picking the wrong one is what once made a command fail
before it ever reached a model. On the manual path the backend selects the range itself; on the in-turn paths this
plugin lands its own planned span.

With no route argument the target is **the model selected in the chat right now** — read from the agent loop's
`modelSelection` projection (`pending ?? lastUsed`), which updates the instant you switch and before any request
header is recorded. The durable header lags a switch, so it is used only as a fallback when that projection has no
selection yet (a brand-new session). If the selected route names a provider with **no registered adapter**, the
command reports that plainly rather than searching other routes or swapping silently. A route you named explicitly
is never swapped either: an unresolvable one is reported as such.

When a plan comes back `noop`, the report names the cause instead of leaving "surface too small" to be guessed at:
if another compactor (usually DSH's own pressure compactor, whose log events carry a `conductor-*` id) just shrank
the history, the line says how much and when — `history was already compacted (144 items, ~90639 tokens) on
<provider>/<model> at 13:04 by DSH's automatic compactor; nothing left to compact`. The same data is in the dry-run
report as `recentCompaction`. This makes the common race — the shipped compactor acting a step before the command —
visible rather than looking like a refusal.

## Configuration

Row `config` accepts every field the shipped backend takes (`headroomTokens`, `retainRatio`,
`summarizationProvider`, `summarizationModel`, `modelPolicies`, `maxTokens`, …) plus a `compactAnyway` block.
Ratios are fractions of the destination window or budget; token fields are ceilings unless marked floor.

| `compactAnyway.*` | Default | Meaning |
| --- | --- | --- |
| `thresholdRatio` | `0.8` | Share of the destination window a request may occupy before pressure acts. |
| `goalRatio` | `0.5` | Amortized aim: land here rather than barely under the threshold, so the next step boundary does not immediately ask again. |
| `headroomRatio` / `headroomMinTokens` / `headroomMaxTokens` | `0.1` / `2048` / `65536` | Pressure headroom, window-proportional. Deliberately not the shipped fixed 65 536, which makes a small window unfittable. |
| `epsilonRatio` | `0.03` | Slack against the threshold, for token-estimator error. |
| `reserveRatio` | `0.05` | Extra reserve for the prompt entering the step, on top of its measured size. |
| `headKeepRatio` / `tailKeepRatio` | `0.12` / `0.3` | Zone budgets as shares of the target. |
| `headKeepMinRatio` / `tailKeepMinRatio` | `0.04` / `0.1` | Floor for each keep, also as a share — an absolute floor larger than a small window's budget is exactly what makes constants unfittable. |
| `headKeepMinTokens` / `tailKeepMinTokens` | `1200` / `3000` | Ceilings on those floors. |
| `summaryRatio` / `summaryMaxRatio` | `0.12` / `0.15` | Summary size as a share of the shadowed span, and as a share of the budget. |
| `summaryMinTokens` / `summaryMaxTokens` | `800` / `24000` | Absolute ends of that range. |
| `tailLadder` / `headLadder` | `[1,.6,.25,0]` / `[.5,.25]` | Rung sequence. |
| `allowHeadDigest` | `true` | Allow the last rung to summarize the opening brief. |
| `landMaxOnUnfit` | `true` | Land the largest reduction when nothing fits — but only when an almost-empty history could still host the destination. |
| `maxPasses` | `2` | Summarization passes per attempt; each re-plans against the surface the previous pass left. A *requested* summary writes one summary. |
| `maxOverflowRetries` | `1` | Provider-confirmed overflow passes before the original error is kept. |
| `summarizerPrefer` | `destination` | Which candidate leads: `destination`, `answered`, or `configured`. |
| `summarizerAllowList` | `[]` | Extra `provider/model` routes allowed to write summaries. Other providers by design, so it is empty: one entry buys reachability when your own routes are down and costs the fact that your text is read elsewhere. |
| `summarizerAttempts` | `3` | Summarization attempts per pass, across routes. |
| `summarizerCooldownMs` | `60000` | How long a refusal keeps a route set aside. |
| `automatic` | `true` | Register the step and overflow listeners at all. With `false`, the tools still work and nothing happens by itself. |

## Verification log

Numbers below are observed on the author's own profile — a local route with a 262 144 window — not estimated.
Route labels in this table and in the tests are invented for publication.

| case | result |
| --- | --- |
| current route, nothing incoming | `noop` — measured 163 247, target 192 937 (`0.8 × 262 144`, headroom 26 214) |
| 140 000-token prompt entering the step | `fit` on rung 2 of 7 — shadowed 122 115, head kept 9 708, tail kept 12 126, summary capped at 7 941 (15 % of the 52 937 budget, not a fixed 24 k), projected 49 880. Rung 1 missed by 922 tokens: the ladder is decision-driven, not "run the same pass again" |
| 200 000-token prompt entering the step | `unfit` — widest legal reduction 144 866, reachable floor 20 855, arithmetic floor 14 478, no exception and no retry loop |
| pressure compaction, live session | with `thresholdRatio` temporarily `0.55`, the author's own session compacted at its own step boundaries: measured surface 165 465 → 81 407, summaries landed through the shipped `compactRegion`, no lost turn |
| requested summary, delegate on a dead port | `local-b/…` refused with `connect ECONNREFUSED 127.0.0.1:<dead port>` (classified `unreachable`, cooled down), the summary was written on the live route anyway: 38 344 shadowed, cap 4 601, 5 852 characters, pressure 103 478 of 192 937 — both routes named in the report |
| `/compactAnyway` after a switch, live chat | command targets the just-selected model (`modelSelection` projection), not the lagging header; out-of-turn bracket reached through `compactNow`; a race with DSH's own compactor reports as an explained `noop`, not a refusal |

Still unverified live: the provider-confirmed overflow branch (needs a real 4xx overflow), and the rendered plugin
detail page.

## Moving to another DSH installation

The release archive is a plain npm tarball, and `install_bundle` accepts a tarball, a directory or a URL the same
way. What to know before and after:

- **Compatibility is checked before anything is downloaded.** The installer reads `engines.dsh` and
  `peerDependencies` from the manifest and refuses an unmet requirement with `incompatible-version`. This bundle
  declares `dsh >=0.3.0-rc.1 <0.4.0` and peers `@deepseek-ai/dsh-compaction ^0.3.0`,
  `@deepseek-ai/dsh-compaction-basic ^0.3.0`, `@deepseek-ai/schemastery ^3.18.1`, because it extends internals of
  those packages. On a DSH outside that range, prefer waiting for a matching build; a version exemption exists
  (`plugin_manager set_version_exemption`, needs an explicit `acceptRisk`) and is a deliberate risk, not a workaround.
- **No registry, no network.** The tarball is self-contained; nothing is fetched at install time beyond pnpm
  resolving the declared peers, which the installation already provides.
- **Realm matters.** The row is inserted at the composition root — the same include leaf where `dsh-base` keeps
  `compaction-basic` — which is why one entry covers the sessions that step events reach. The plugin logs one
  `compact-anyway: armed (compaction …, tokenMeter …, pruner …)` line the first time it sees an agent step: seeing
  that line *is* the realm check, because it proves the realm this entry loaded into receives step dispatches at all.
- **Takeover is profile-wide** and is opt-in (see Install in README). Until you disable `compaction-basic`, installing
  this bundle changes no session's behaviour.
- **Updates.** A `file:`/tarball dependency has no automatic update path: install the newer tarball over it
  (`remove_bundle`, then `install_bundle`).
- **After a DSH upgrade**, check the seams below before re-enabling the takeover. If one of them moved, the plugin
  fails loudly at import or at the first pass — it cannot silently produce bad summaries, because every decision is
  priced through these calls.

### Seams this plugin depends on

| seam | used for |
| --- | --- |
| `compaction` service (`compactRegion`, `compactIfNeeded`, `compactNow`), `CompactionEngine`, `ManualCompactionError` | the durable transaction that replaces a surface region with a summary |
| `BasicCompactionEngine` (`summarize`, resolved `config`) | the one-shot summarizer this engine steers rather than replaces |
| `toolPairingBalancedBefore` / `…After` | legal cut positions, so a cut never separates a tool call from its result |
| `agent/pre-step` (`modelSelection`, `messages`, `signal`), `agent/status`, `agent/request-error`, `session/event` | where pressure, the switch check, and overflow recovery are observed |
| `tokenMeter.measure(session, header)` / `estimateMessage` | per-route prices of the surface and of the entering prompt |
| `llm.resolveModelInfo(provider, model)` | destination and candidate windows |
| `session.requestHeader()` / `surface.nodes` / `eventAt(seq)` / `replaceGeneration` | durable route, surface identity, progress proof |
| `tools.register` | the two tools |
| `toolResultPruner` (optional) | model-free reduction before the first pass |

## Boundaries

- **The middle is summarized in one pass.** A middle too large for the chosen summarizer's own window is pre-filtered
  out of the candidate list (a route that cannot read it is never asked), and if no route can read it the pass says so.
  Map-reduce over that middle is not implemented.
- **The plan is reported and logged, not persisted.** Decisions are not reconstructible from the session log alone; a
  durable `compaction/plan` event is the next piece of work.
- **Cost of the allow-list.** Anything in `summarizerAllowList` may be asked to read your conversation text. Empty by
  default for that reason.
- **Estimator error is absorbed, not measured.** `epsilonRatio` is a margin, not a proof; the shipped provider-confirmed
  overflow path remains the backstop, and this plugin keeps its retry accounting identical to the shipped one.

## Development

```
node planner.test.mjs && node routes.test.mjs && node command.test.mjs   # 48 + 13 + 14 assertions
node --check anyway.js                                                   # syntax
```

`planner.js`, `routes.js` and `command.js` import nothing, so the arithmetic, the route policy and the command grammar
are testable without DSH; `anyway.js` holds all the integration.

Iterating **on a live host** (not needed on a fresh install): the host caches an imported entry module for the life of
the process, and a *failed* import stays cached too. A code edit therefore needs either an app restart or a new entry
specifier (bump `main` / `exports["."]`) before the recomposed composition runs the new code. Patch-file edits and
enable/disable need neither.
