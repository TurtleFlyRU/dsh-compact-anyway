# Compact Anyway

A smarter conversation-compaction plugin for [DeepSeek Harness](https://deepseek.com). When a chat gets
too long, it summarizes the old parts so the session still fits — and it makes sure the result actually
fits **the model you are switching to**, and that the summary can always be written by **some model that
is reachable right now**.

It is an add-on backend: it reuses DSH's own compaction, its tool-pairing rules and its durable history.
Only the decisions change — what to keep, how big to make the summary, which model prices the budget, and
which model writes the summary.

- Version 0.3.6 · MIT · tested against DSH **0.3.0-rc.4** (Electron/Node 24)
- No dependencies of its own — it uses three DSH packages every install already has
- 75 offline tests (`planner` / `routes` / `command`) — no DSH, no network, no model needed to run them

## What problems it solves

DSH's built-in compaction works, but two things break in real use:

1. **Switching models can fail because of compaction itself.** The built-in backend measures the chat
   against the model that *last answered*, shrinks the oldest history, and hopes it is small enough. When
   you switch to a smaller model, this fails with `MODEL_SWITCH_COMPACTION_FAILED` — and retrying does not
   help, because the retry measures the same way. Its sizes are fixed constants, so a 32k model and a 262k
   model are treated the same, and your opening instructions get cut first no matter what they say.

2. **Sometimes nobody can write the summary.** The built-in summarizer uses one chosen route (a delegate,
   or the last-answered model). If that endpoint is a local tunnel that has since closed, the summary is not
   just late — it is impossible, and the switch dies with it, even though other configured models would have
   answered fine. The conversation was never too big; one entry in its history was simply gone.

**Compact Anyway fixes both.** It measures against *the model you are about to use*, keeps your opening
brief and recent steps, caps the summary so the fit is guaranteed by arithmetic (not by luck or retries),
and writes the summary on whichever reachable model answers first — cooling down a dead route instead of
stuck on it. If even an empty history cannot fit a model, it says so plainly *before* spending any model
call: *"this agent needs at least N tokens of window"* — and leaves your history untouched rather than
trashing a conversation for a switch that was never going to work.

## Install

Grab the release tarball (from [Releases](https://github.com/TurtleFlyRU/dsh-compact-anyway/releases) or a
local build) and install it in DSH:

```
plugin_manager install_bundle  target=file:<path to dsh-compact-anyway-0.3.6.tgz>
```

You can also point it at an unpacked directory, or at a release URL directly:

```
install_bundle  target=https://github.com/TurtleFlyRU/dsh-compact-anyway/releases/download/v0.3.6/dsh-compact-anyway-0.3.6.tgz
```

**It installs additively** — nothing about your sessions changes yet. To make agents actually use it, open
the bundle's `cordis.patch.yml` and uncomment the last two lines (this turns off the built-in backend, since
only one compaction implementation can be active):

```yaml
- id: compaction-basic
  disabled: true
```

Then reinstall (`remove_bundle` + `install_bundle`) — an enable/disable toggle does not re-read the patch.
**Rollback:** re-comment those two lines and reinstall, or just disable the bundle. Either backend can read
history written by the other; this plugin adds no new session event types.

## How to run it

Everything acts on the chat you are typing in — no session ids.

### Just compact this chat now

```
/compactAnyway
```

Summarizes right away (even if there is still room — asking early is how *you* choose what gets dropped) and
answers with one line: which model wrote the summary, which refused and why, and where you landed against
the target.

### Plan first, write nothing

```
/compactAnyway dry
```

Shows the budget, the zones it would keep, and the range it would summarize — writes nothing. Good for a
look before committing.

### Check or fit a specific model

```
/compactAnyway local-b/big-model        compact to fit that model's window
/compactAnyway local-b/big-model dry    just check whether it would fit; write nothing
```

This answers *"will the model I'm about to pick hold this history?"* **before** you switch — the question that
used to require a failed switch to learn. `dry` also accepts `plan`, `dry-run`, `--dry-run`, `-n`; order is free.
A typo just prints the usage line and touches nothing, so a mistyped flag can never mean "write".

### Two tools (for the agent, not you)

```
compaction_plan({ provider?, model?, incomingTokens? })   read-only: shows the plan, writes nothing
summary_anyway({ provider?, model?, dryRun? })            writes the summary now on a reachable route
```

`incomingTokens` answers *"would it still fit if the next prompt were this big?"* without switching. Both are
safe to call from a chat already close to its limit.

## Configuration

Optional. Set it in the row's `config` → `compactAnyway: { … }`. Every knob is a fraction of the destination
model's window/budget (that is the point — no magic constants). The most useful few:

| key | default | meaning |
| --- | --- | --- |
| `thresholdRatio` | `0.8` | How full before compaction kicks in, as a share of the model's window. |
| `headKeepRatio` / `tailKeepRatio` | `0.12` / `0.3` | How much of the opening brief and recent steps to keep verbatim. |
| `allowHeadDigest` | `true` | Last resort: let the opening brief be summarized too. Set `false` if your persona/constraints live in the first message. |
| `automatic` | `true` | Turn off (`false`) to keep only the command and tools, with nothing happening on its own. |

The full table (headroom, reserve, summary caps, ladder, route failover, cooldowns) is in
[docs/DETAIL.md](docs/DETAIL.md).

## Files

| file | role |
| --- | --- |
| `anyway.js` | the plugin: engine, listeners, tools, route failover, command |
| `planner.js` | pure math: budget, zones, ladder, floors — imports nothing |
| `routes.js` | pure logic: candidate order, window filter, cooldowns — imports nothing |
| `command.js` | the `/compactAnyway` argument grammar — imports nothing |
| `*.test.mjs` | 75 assertions, run with any Node ≥ 20 |
| `docs/DETAIL.md` | full design, config reference, verification log, seams, boundaries |

## Development

```
node planner.test.mjs && node routes.test.mjs && node command.test.mjs   # tests (no DSH needed)
node --check anyway.js                                                   # syntax
```

For the deep version — how convergence is guaranteed, every config field, the live verification log, and the
exact DSH seams it relies on — read [docs/DETAIL.md](docs/DETAIL.md).
