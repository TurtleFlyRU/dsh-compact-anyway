/**
 * Planner test suite — plain ESM, no test runner, no DSH.
 *
 *   node planner.test.mjs
 *
 * Covers the budget arithmetic, the sacrifice ladder, the legal-cut snapping, the
 * unfit report, and the two properties the guarantee rests on: the ladder is
 * monotone, and every decision is a share of the destination window rather than a
 * hard-coded number.
 */

import { budgetOf, normalisePolicy, planCompactAnyway } from './planner.js'

const policy = normalisePolicy()
let passed = 0
let failed = 0

function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (ok) passed += 1
  else failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`)
}

const surface = (count, each) => Array.from({ length: count }, (_, index) => ({ seq: 300 + index, tokens: each }))
const open = count => Array.from({ length: count }, () => true)

const budget = budgetOf({ contextWindow: 262144, reservedOutputTokens: 32760, incomingTokens: 2000, policy })
check('budget target mirrors the shipped formula', budget.target, 184915)
check('budget goal is the amortized aim', budget.goal, 112817)

const nodes = surface(40, 10000)
const plan = planCompactAnyway({
  nodes,
  firstIdx: 1,
  totalTokens: 400000,
  budget,
  policy,
  safeStart: open(40),
  safeEnd: open(40),
  envelopeTokens: 20000,
})
check('heavy surface fits', plan.status, 'fit')
check('lands the amortized aim, not barely under target', plan.amortized, true)
check('sacrifices tail before head', plan.candidate.label, 'tail x0.6')
check('keeps the opening brief', plan.headKeptTokens, 30000)
check('keeps the recent tail', plan.tailKeptTokens, 30000)
check('range', plan.range, { startSeq: 304, endSeq: 336 })
check('summary cap is the planned budget', plan.summaryCapTokens, 24000)
check('projected pressure', plan.projectedTokens, 94000)

const cutAt30Only = nodes.map((_, index) => index <= 30)
check('tail cut snaps to a legal position', planCompactAnyway({
  nodes,
  firstIdx: 1,
  totalTokens: 400000,
  budget,
  policy,
  safeStart: open(40),
  safeEnd: cutAt30Only,
}).range.endSeq <= 330, true)

const startBlocked = open(40)
startBlocked[4] = false
check('head cut snaps forward', planCompactAnyway({
  nodes,
  firstIdx: 1,
  totalTokens: 400000,
  budget,
  policy,
  safeStart: startBlocked,
  safeEnd: open(40),
}).range.startSeq, 305)

check('nothing to do stays a noop', planCompactAnyway({
  nodes: surface(20, 5000),
  firstIdx: 1,
  totalTokens: 100000,
  budget,
  policy,
  safeStart: open(20),
  safeEnd: open(20),
}).status, 'noop')

const tiny = budgetOf({ contextWindow: 16384, reservedOutputTokens: 4096, incomingTokens: 1500, policy })
const unfit = planCompactAnyway({
  nodes: surface(30, 20000),
  firstIdx: 1,
  totalTokens: 600000,
  budget: tiny,
  policy,
  safeStart: open(30),
  safeEnd: open(30),
  envelopeTokens: 22000,
})
check('an impossible budget reports instead of failing', unfit.status, 'unfit')
check('unfit still names the widest reduction', unfit.range !== null, true)
check('unfit reports the reachable floor', unfit.floorTokens > tiny.target, true)
check('unfit reports the arithmetic floor', unfit.envelopeFloorTokens, 22800)
check('the ladder is finite', unfit.trace.length, 7)
check('no digest rung when the brief is protected', planCompactAnyway({
  nodes: surface(30, 20000),
  firstIdx: 1,
  totalTokens: 600000,
  budget: tiny,
  policy: normalisePolicy({ allowHeadDigest: false }),
  safeStart: open(30),
  safeEnd: open(30),
}).trace.some(rung => rung.label === 'head digested'), false)

const starved = budgetOf({ contextWindow: 8192, reservedOutputTokens: 8000, incomingTokens: 0, policy })
const impossible = planCompactAnyway({
  nodes,
  firstIdx: 1,
  totalTokens: 400000,
  budget: starved,
  policy,
  safeStart: open(40),
  safeEnd: open(40),
})
check('a fully reserved window is unfit before any model call', impossible.status, 'unfit')
check('and no range is offered', impossible.range, null)

// Percentages come from the destination window, never from constants: sweep it.
for (const window of [32768, 65536, 131072, 262144, 1048576]) {
  const swept = budgetOf({ contextWindow: window, reservedOutputTokens: Math.floor(window * 0.125), incomingTokens: 1000, policy })
  const fine = surface(4000, 500)
  const result = planCompactAnyway({
    nodes: fine,
    firstIdx: 1,
    totalTokens: 2000000,
    budget: swept,
    policy,
    safeStart: open(4000),
    safeEnd: open(4000),
    envelopeTokens: Math.floor(window * 0.08),
  })
  const headRatio = result.headKeptTokens / swept.target
  const monotone = result.trace.every((rung, index) => index === 0
    || rung.shadowedTokens >= result.trace[index - 1].shadowedTokens)
  check(`w=${window} reaches its budget`, result.status === 'fit' && result.projectedTokens <= swept.target, true)
  check(`w=${window} head keep tracks the window share`, headRatio > 0.1 && headRatio < 0.25, true)
  check(`w=${window} ladder only grows`, monotone, true)
  check(`w=${window} brief and tail both survive`, result.headKeptTokens > 0 && result.tailKeptTokens > 0, true)
}

// A requested summary has to be worth writing, and it has to leave something verbatim.
const roomy = budgetOf({ contextWindow: 1048576, reservedOutputTokens: 0, incomingTokens: 0, policy })
const comfortable = surface(20, 2000)
const shared = {
  nodes: comfortable,
  firstIdx: 1,
  totalTokens: 41000,
  budget: roomy,
  policy,
  safeStart: open(20),
  safeEnd: open(20),
  envelopeTokens: 1000,
}
check('comfortable budget needs no compaction', planCompactAnyway(shared).status, 'noop')
const forced = planCompactAnyway({ ...shared, force: true, forceMinTokens: 6000 })
check('a requested summary runs anyway', forced.status, 'fit')
check('a requested summary shadows a span worth reading', forced.shadowedTokens >= 6000, true)
check('a requested summary keeps something verbatim', forced.headKeptTokens + forced.tailKeptTokens > 0, true)
check('a requested summary still caps its summary to the plan', forced.summaryCapTokens > 0 && forced.projectedTokens <= roomy.target, true)
const thin = planCompactAnyway({
  ...shared,
  nodes: surface(4, 500),
  totalTokens: 2500,
  safeStart: open(4),
  safeEnd: open(4),
  force: true,
  forceMinTokens: 2048,
})
check('too little to summarize is reported, not written', thin.status, 'noop')
check('the thin case says why', /worth summarizing/.test(thin.reason ?? ''), true)

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
