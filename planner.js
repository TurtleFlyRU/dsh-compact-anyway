/**
 * Compact Anyway — convergence planner.
 *
 * Pure arithmetic over already-measured token prices: no DSH imports, no I/O, no
 * model calls. Every decision is therefore reproducible and unit-testable, which is
 * the point — a compaction that "always fits" has to be provable, not retryable.
 *
 * Contract:
 *
 *   Given the priced surface of a session and the token budget one destination
 *   model can host, return the least destructive contiguous compaction range whose
 *   projected result reaches that budget. Candidates are ordered by sacrifice
 *   priority and each later candidate shadows at least as much as the previous one,
 *   so the first acceptable candidate is the least destructive one and the search
 *   terminates on a finite list. When no candidate reaches the budget, the plan
 *   still names the largest available reduction and reports the reachable floor
 *   instead of failing.
 *
 * The caller supplies token prices measured for the *destination* route plus two
 * boolean arrays saying where a cut is legal, which keeps tool-call/result pairing
 * rules on the session side and this module free of DSH types.
 *
 * @module compact-anyway/planner
 */

/** Tunable priorities and guards. Ratios are fractions; token fields are absolute. */
export const DEFAULT_POLICY = Object.freeze({
  /** Fraction of the destination window a request may occupy before pressure acts. */
  thresholdRatio: 0.8,
  /** Window-proportional clamp for the pressure headroom. Deliberately smaller than
   *  the shipped fixed 65536 default, which makes a small window unfittable. */
  headroomRatio: 0.1,
  headroomMaxTokens: 65536,
  headroomMinTokens: 2048,
  /** Slack kept against the threshold to absorb token-estimator error. */
  epsilonRatio: 0.03,
  /** Reserve for the prompt about to enter the step, on top of its measured size. */
  reserveRatio: 0.05,
  /** Amortization aim: after a compaction, come down to this share of the window so
   *  the next few step boundaries do not immediately ask for another one. */
  goalRatio: 0.5,
  /** Verbatim budget for the opening brief, as a share of the target. The absolute
   *  field is only a ceiling: a floor larger than a small window's budget is exactly
   *  what makes fixed constants unfittable, so the floor is a share too. */
  headKeepRatio: 0.12,
  headKeepMinRatio: 0.04,
  headKeepMinTokens: 1200,
  /** Verbatim budget for the recent tail, as a share of the target, ceiling-capped. */
  tailKeepRatio: 0.3,
  tailKeepMinRatio: 0.1,
  tailKeepMinTokens: 3000,
  /** Tail keeps to try, in sacrifice order, as multipliers of the nominal tail. */
  tailLadder: Object.freeze([1, 0.6, 0.25, 0]),
  /** Head keeps to try after the tail is exhausted, as multipliers of the nominal head. */
  headLadder: Object.freeze([0.5, 0.25]),
  /** Last resort: let the opening brief enter the summary too. */
  allowHeadDigest: true,
  /** Expected summary size as a share of the shadowed span. The ceiling is a share of
   *  the budget as well, so a 32k window is not asked to carry a 24k summary. */
  summaryRatio: 0.12,
  summaryMaxRatio: 0.15,
  summaryMinTokens: 800,
  summaryMaxTokens: 24000,
  /** How many summarization passes one attempt may spend before giving up. Each pass
   *  re-plans against the surface the previous pass left behind. */
  maxPasses: 2,
  /** Provider-confirmed overflow passes allowed before the original error is kept. */
  maxOverflowRetries: 1,
  /** Land the largest available reduction even when nothing can reach the budget,
   *  so a model switch is never blocked by compaction itself. */
  landMaxOnUnfit: true,
  /** Which route writes the summary first. `destination` deliberately ignores the
   *  session's memory of past routes: the route the step is about to use is the one
   *  that has to answer anyway, whereas "the route that last answered" can be a
   *  tunnel that closed since — and then no summary can be written at all. */
  summarizerPrefer: 'destination',
  /** Additional `provider/model` routes allowed to write summaries when neither the
   *  destination nor the session's own route can carry the text. These are other
   *  providers by design, so the list has to be asked for explicitly. */
  summarizerAllowList: Object.freeze([]),
  /** How long a route that just refused stays set aside, so one dead port does not
   *  consume every attempt of every later compaction. */
  summarizerCooldownMs: 60000,
  /** Summarization attempts one pass may spend across routes. */
  summarizerAttempts: 3,
});

/** Merge caller overrides over the defaults and clamp every field into a legal range. */
export function normalisePolicy(overrides = {}) {
  const source = { ...DEFAULT_POLICY, ...overrides };
  const ratio = (value, fallback) => (Number.isFinite(value) && value >= 0 && value < 1 ? value : fallback);
  const tokens = (value, fallback) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback);
  const ladder = (value, fallback) => (Array.isArray(value) && value.length > 0 && value.every(n => Number.isFinite(n) && n >= 0)
    ? Object.freeze([...new Set(value.map(n => Math.min(1, Math.max(0, n))))])
    : fallback);
  const list = (value, fallback) => (Array.isArray(value)
    ? Object.freeze(value.filter(item => typeof item === 'string' && item.includes('/')).map(item => item.trim()))
    : fallback);
  return Object.freeze({
    thresholdRatio: ratio(source.thresholdRatio, DEFAULT_POLICY.thresholdRatio),
    headroomRatio: ratio(source.headroomRatio, DEFAULT_POLICY.headroomRatio),
    epsilonRatio: ratio(source.epsilonRatio, DEFAULT_POLICY.epsilonRatio),
    reserveRatio: ratio(source.reserveRatio, DEFAULT_POLICY.reserveRatio),
    goalRatio: ratio(source.goalRatio, DEFAULT_POLICY.goalRatio),
    headKeepRatio: ratio(source.headKeepRatio, DEFAULT_POLICY.headKeepRatio),
    tailKeepRatio: ratio(source.tailKeepRatio, DEFAULT_POLICY.tailKeepRatio),
    summaryRatio: ratio(source.summaryRatio, DEFAULT_POLICY.summaryRatio),
    headKeepMinRatio: ratio(source.headKeepMinRatio, DEFAULT_POLICY.headKeepMinRatio),
    tailKeepMinRatio: ratio(source.tailKeepMinRatio, DEFAULT_POLICY.tailKeepMinRatio),
    summaryMaxRatio: ratio(source.summaryMaxRatio, DEFAULT_POLICY.summaryMaxRatio),
    headroomMaxTokens: tokens(source.headroomMaxTokens, DEFAULT_POLICY.headroomMaxTokens),
    headroomMinTokens: tokens(source.headroomMinTokens, DEFAULT_POLICY.headroomMinTokens),
    headKeepMinTokens: tokens(source.headKeepMinTokens, DEFAULT_POLICY.headKeepMinTokens),
    tailKeepMinTokens: tokens(source.tailKeepMinTokens, DEFAULT_POLICY.tailKeepMinTokens),
    summaryMinTokens: tokens(source.summaryMinTokens, DEFAULT_POLICY.summaryMinTokens),
    summaryMaxTokens: tokens(source.summaryMaxTokens, DEFAULT_POLICY.summaryMaxTokens),
    maxPasses: Math.max(1, tokens(source.maxPasses, DEFAULT_POLICY.maxPasses)),
    maxOverflowRetries: Math.max(0, tokens(source.maxOverflowRetries, DEFAULT_POLICY.maxOverflowRetries)),
    landMaxOnUnfit: source.landMaxOnUnfit !== false,
    summarizerPrefer: ['destination', 'answered', 'configured'].includes(source.summarizerPrefer)
      ? source.summarizerPrefer
      : DEFAULT_POLICY.summarizerPrefer,
    summarizerAllowList: list(source.summarizerAllowList, DEFAULT_POLICY.summarizerAllowList),
    summarizerCooldownMs: tokens(source.summarizerCooldownMs, DEFAULT_POLICY.summarizerCooldownMs),
    summarizerAttempts: Math.max(1, tokens(source.summarizerAttempts, DEFAULT_POLICY.summarizerAttempts)),
    tailLadder: ladder(source.tailLadder, DEFAULT_POLICY.tailLadder),
    headLadder: ladder(source.headLadder, DEFAULT_POLICY.headLadder),
    allowHeadDigest: source.allowHeadDigest !== false,
  });
}

/**
 * Turn one destination model's capacity into the token target a compaction must
 * reach. The hard constraint mirrors the shipped pressure formula
 * `floor(min(W * thresholdRatio, W - reservedOutput - headroom))`, then gives up the
 * estimator slack and the reserve for the prompt about to enter the step.
 *
 * @param input.contextWindow - adapter-declared capacity of the destination model.
 * @param input.reservedOutputTokens - output tokens one request reserves on that route.
 * @param input.incomingTokens - measured tokens of the prompt entering the step.
 * @param input.policy - normalised policy.
 * @returns the budget with every intermediate figure retained for diagnostics.
 */
export function budgetOf({ contextWindow, reservedOutputTokens = 0, incomingTokens = 0, policy }) {
  const window = Math.max(1, Math.floor(contextWindow));
  const headroom = clamp(
    Math.floor(window * policy.headroomRatio),
    Math.min(policy.headroomMinTokens, window),
    Math.min(policy.headroomMaxTokens, window),
  );
  const reservedOutput = Math.max(0, Math.floor(reservedOutputTokens));
  const incoming = Math.max(0, Math.floor(incomingTokens));
  const byRatio = Math.floor(window * policy.thresholdRatio);
  const byCapacity = window - reservedOutput - headroom;
  const threshold = Math.max(0, Math.min(byRatio, byCapacity));
  const epsilon = Math.ceil(threshold * policy.epsilonRatio);
  const reserve = incoming + Math.ceil(threshold * policy.reserveRatio);
  const target = Math.max(0, threshold - epsilon - reserve);
  return Object.freeze({
    window,
    headroom,
    reservedOutput,
    incoming,
    threshold,
    epsilon,
    reserve,
    target,
    /** Amortized aim, never looser than `target`. */
    goal: Math.max(0, Math.min(target, Math.floor(window * policy.goalRatio) - reserve - epsilon)),
    /** A window that cannot host this agent at all: its capacity is fully reserved. */
    infeasible: byCapacity <= 0,
  });
}

/**
 * Pick the least destructive compaction range that reaches the budget.
 *
 * @param input.nodes - priced surface nodes in surface order: `{ seq, tokens }`.
 * @param input.firstIdx - index of the first compactable node (skips the system head).
 * @param input.totalTokens - measured request pressure of the whole surface today.
 * @param input.budget - result of `budgetOf`.
 * @param input.policy - normalised policy.
 * @param input.safeStart - `safeStart[i]`: a cut immediately before `i` is legal.
 * @param input.safeEnd - `safeEnd[i]`: a cut immediately after `i` is legal.
 * @param input.envelopeTokens - optional system-instruction and tool-schema cost,
 *   used only to report the arithmetic floor.
 * @returns a plan whose `status` is `'noop' | 'fit' | 'unfit'`, with the chosen range
 *   and the full candidate trace that led to it.
 */
export function planCompactAnyway({
  nodes,
  firstIdx = 0,
  totalTokens,
  budget,
  policy,
  safeStart = [],
  safeEnd = [],
  envelopeTokens = 0,
  force = false,
  forceMinTokens = 0,
}) {
  const start = clampIndex(firstIdx, nodes.length);
  const prices = nodes.map(node => Math.max(0, Math.floor(node.tokens) || 0));
  const measured = Math.max(0, Math.floor(totalTokens));
  const prefix = prefixSums(prices);
  const sum = (from, to) => (to < from ? 0 : prefix[to + 1] - prefix[from]);
  const need = measured - budget.target;
  const base = Object.freeze({
    status: 'noop',
    measuredTokens: measured,
    needTokens: need,
    forced: force === true,
    goalNeedTokens: measured - budget.goal,
    targetTokens: budget.target,
    goalTokens: budget.goal,
    range: null,
    shadowedTokens: 0,
    summaryCapTokens: 0,
    projectedTokens: measured,
    amortized: false,
    floorTokens: null,
    trace: [],
  });

  if (budget.infeasible) {
    return { ...base, status: 'unfit', reason: 'destination window is fully reserved by output and headroom' };
  }
  if (nodes.length - start < 3) {
    return { ...base, status: 'noop', reason: 'surface is too small to keep a head, a summary, and a tail' };
  }
  if (need <= 0) {
    if (force !== true) return { ...base, status: 'noop', reason: 'already inside the budget' };
    // A forced summary runs the same ladder with the hard requirement relaxed to "land
    // the nominal keeps": it digests the middle now, while there is still room to choose
    // what to lose, instead of waiting until the budget chooses for you. Each rung's own fit
    // test still compares against the budget, so the nominal rung wins while there is room:
    // a forced summary chooses what to lose, it does not lose more.
  }
  // A summary of a 900-token middle is not a summary, it is noise with a checkpoint in
  // front of it: while the budget is comfortable the ladder keeps giving up keeps until the
  // shadowed span is actually worth reading, and the opening brief is sacrificed last.
  const forced = force === true && need <= 0;

  const surfaceTokens = sum(start, prices.length - 1);
  // Every keep and cap is a share of the destination budget, with the absolute policy
  // field acting only as a ceiling. This is what makes the guarantee hold on a 32k
  // route as well as on a 256k one: the numbers scale with the window instead of
  // being tuned for one model.
  const headFloor = Math.min(policy.headKeepMinTokens, Math.round(budget.target * policy.headKeepMinRatio));
  const tailFloor = Math.min(policy.tailKeepMinTokens, Math.round(budget.target * policy.tailKeepMinRatio));
  const summaryCeiling = Math.max(
    256,
    Math.min(policy.summaryMaxTokens, Math.round(budget.target * policy.summaryMaxRatio)),
  );
  const summaryFloor = Math.min(policy.summaryMinTokens, summaryCeiling);
  const headNominal = Math.min(Math.max(headFloor, Math.round(budget.target * policy.headKeepRatio)), surfaceTokens);
  const tailNominal = Math.min(Math.max(tailFloor, Math.round(budget.target * policy.tailKeepRatio)), surfaceTokens);
  const lastNodePrice = prices[prices.length - 1] ?? 0;

  let fallback = null;
  let widest = null;
  const trace = [];

  for (const candidate of candidates({ policy, headNominal, tailNominal })) {
    const chosen = selectRange({
      sum,
      count: prices.length,
      start,
      headKeep: candidate.headKeep,
      tailKeep: Math.max(candidate.tailKeep, lastNodePrice),
      safeStart,
      safeEnd,
    });
    if (chosen === null) {
      trace.push({ ...candidate, skipped: 'no legal cut' });
      continue;
    }
    const shadowed = sum(chosen.startIdx, chosen.endIdx);
    const cap = clamp(Math.round(shadowed * policy.summaryRatio), summaryFloor, summaryCeiling);
    const projected = measured - Math.max(0, shadowed - cap);
    const entry = {
      ...candidate,
      startSeq: nodes[chosen.startIdx].seq,
      endSeq: nodes[chosen.endIdx].seq,
      nodeCount: chosen.endIdx - chosen.startIdx + 1,
      headKeptTokens: sum(start, chosen.startIdx - 1),
      tailKeptTokens: sum(chosen.endIdx + 1, prices.length - 1),
      shadowedTokens: shadowed,
      summaryCapTokens: cap,
      projectedTokens: projected,
      fits: projected <= budget.target && (!forced || shadowed >= forceMinTokens),
      meetsGoal: projected <= budget.goal && (!forced || shadowed >= forceMinTokens),
    };
    trace.push(entry);
    if (widest === null || shadowed > widest.shadowedTokens) widest = entry;
    // Later candidates shadow at least as much, so the first acceptable one is the
    // least destructive. Stop at the amortized aim; a hard-constraint hit is only a
    // fallback in case no candidate ever reaches the aim.
    if (entry.meetsGoal) return accepted(entry, true);
    if (fallback === null && entry.fits) fallback = entry;
  }

  if (fallback !== null) return accepted(fallback, false);

  const reachable = widest === null ? measured : widest.projectedTokens;
  if (forced) {
    return {
      ...base,
      status: 'noop',
      reason: widest === null
        ? 'no legal cut exists on this surface'
        : `only ${widest.shadowedTokens} tokens could be shadowed, below the ${forceMinTokens} worth summarizing`,
      trace,
    };
  }
  return {
    ...base,
    status: 'unfit',
    range: widest === null ? null : { startSeq: widest.startSeq, endSeq: widest.endSeq },
    shadowedTokens: widest === null ? 0 : widest.shadowedTokens,
    summaryCapTokens: widest === null ? 0 : widest.summaryCapTokens,
    projectedTokens: reachable,
    /** The lowest request pressure this mechanism can reach, and next to it the
     *  arithmetic floor no compaction can cross: the conversation envelope plus the
     *  smallest summary worth writing. */
    floorTokens: reachable,
    envelopeFloorTokens: Math.max(0, Math.floor(envelopeTokens)) + summaryFloor,
    trace,
    reason: widest === null
      ? 'no legal cut exists on this surface'
      : `the widest legal reduction still leaves ${reachable} tokens above the ${budget.target} token target`,
  };

  function accepted(entry, amortized) {
    return {
      ...base,
      status: 'fit',
      range: { startSeq: entry.startSeq, endSeq: entry.endSeq },
      shadowedTokens: entry.shadowedTokens,
      summaryCapTokens: entry.summaryCapTokens,
      projectedTokens: entry.projectedTokens,
      headKeptTokens: entry.headKeptTokens,
      tailKeptTokens: entry.tailKeptTokens,
      amortized,
      candidate: { label: entry.label, headKeep: entry.headKeep, tailKeep: entry.tailKeep },
      trace,
    };
  }
}

/**
 * Candidate keep-pairs in sacrifice order: the recent tail gives way first, the
 * opening brief second, and only the last candidate lets the brief be digested.
 * Duplicate pairs are collapsed, so a policy with one-step ladders stays short.
 */
function candidates({ policy, headNominal, tailNominal }) {
  const out = [];
  const seen = new Set();
  const push = (headKeep, tailKeep, label) => {
    const pair = { headKeep: Math.max(0, Math.floor(headKeep)), tailKeep: Math.max(0, Math.floor(tailKeep)), label };
    const key = `${pair.headKeep}/${pair.tailKeep}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(pair);
  };
  for (const multiplier of policy.tailLadder) {
    push(headNominal, Math.round(tailNominal * multiplier), `tail x${multiplier}`);
  }
  for (const multiplier of policy.headLadder) {
    push(Math.round(headNominal * multiplier), 0, `head x${multiplier}`);
  }
  if (policy.allowHeadDigest) push(0, 0, 'head digested');
  return out;
}

/**
 * Resolve one candidate's head and tail keeps to an inclusive shadowable index range.
 * The tail grows leftwards until its verbatim suffix reaches `tailKeep`, then the cut
 * walks further left only to land on a legal position, so an assistant tool call and
 * its result are never split. Growing the tail can cost the fit; that is what the
 * next candidate is for.
 */
function selectRange({ sum, count, start, headKeep, tailKeep, safeStart, safeEnd }) {
  const last = count - 1;
  let startIdx = start;
  while (startIdx <= last && sum(start, startIdx - 1) < headKeep) startIdx += 1;
  while (startIdx <= last && safeStart[startIdx] === false) startIdx += 1;
  if (startIdx > last) return null;

  let tailStart = last + 1;
  while (tailStart - 1 > startIdx && sum(tailStart - 1, last) <= tailKeep) tailStart -= 1;
  while (tailStart - 1 > startIdx && safeEnd[tailStart - 1] === false) tailStart -= 1;

  const endIdx = tailStart - 1;
  if (endIdx < startIdx) return null;
  return { startIdx, endIdx };
}

function prefixSums(prices) {
  const out = [0];
  for (const price of prices) out.push(out[out.length - 1] + price);
  return out;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function clampIndex(value, length) {
  return Number.isFinite(value) ? Math.max(0, Math.min(Math.floor(value), length)) : 0;
}
