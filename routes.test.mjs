/**
 * Route-choice tests: which route writes the summary, and what a refusal means.
 * Run with the bundled Electron-as-node runtime:
 *   ELECTRON_RUN_AS_NODE=1 "DeepSeek Harness.exe" routes.test.mjs
 *
 * Route names here are invented. They are ordered `local-a` / `local-b` so the scenarios
 * read the way the failure actually looked — one live route, one whose endpoint is gone —
 * without describing anyone's real endpoints.
 */
import assert from 'node:assert/strict'
import { classifySummarizerFailure, mergeCandidates, orderSummarizerRoutes, routeKey } from './routes.js'

let passed = 0
let failed = 0
const check = (name, body) => {
  try {
    body()
    passed += 1
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}: ${error.message}`)
  }
}

const route = (provider, model, contextWindow, source) => ({ provider, model, contextWindow, source })

check('a closed local port is classified as unreachable', () => {
  assert.equal(classifySummarizerFailure(new Error('connect ECONNREFUSED 127.0.0.1:41081')), 'unreachable')
  assert.equal(classifySummarizerFailure(Object.assign(new Error('request failed'), { cause: { code: 'ECONNREFUSED' } })), 'unreachable')
  assert.equal(classifySummarizerFailure(new Error('fetch failed')), 'unreachable')
})

check('a too-small summarization window is classified apart from a dead route', () => {
  assert.equal(classifySummarizerFailure(new Error("This model's maximum context length is 8192 tokens")), 'too-large')
  assert.equal(classifySummarizerFailure(new Error('413 Request Entity Too Large')), 'too-large')
})

check('credentials and throttling have their own classes', () => {
  assert.equal(classifySummarizerFailure(new Error('Invalid API key')), 'unauthorized')
  assert.equal(classifySummarizerFailure(new Error('429 Too Many Requests')), 'throttled')
  assert.equal(classifySummarizerFailure(new Error('server is busy')), 'throttled')
})

check('cancellation stops the sequence instead of failing over', () => {
  assert.equal(classifySummarizerFailure(Object.assign(new Error('aborted'), { name: 'AbortError' })), 'aborted')
  assert.equal(classifySummarizerFailure(Object.assign(new Error('x'), { code: 'ABORT_ERR' })), 'aborted')
})

check('the destination route leads by default', () => {
  const { ordered } = orderSummarizerRoutes({
    candidates: [
      route('local-a', 'big', 262144, 'destination'),
      route('local-b', 'old', 262144, 'answered'),
      route('deepseek', 'chat', 128000, 'configured'),
    ],
    hostTokens: 1000,
  })
  assert.deepEqual(ordered.map(routeKey), ['local-a/big', 'local-b/old', 'deepseek/chat'])
})

check('a dead route is asked only after the destination, and the order survives a refusal', () => {
  const cooling = new Map([['local-b/old', Date.now() + 60000]])
  const { ordered, rejected } = orderSummarizerRoutes({
    candidates: [
      route('local-b', 'old', 262144, 'answered'),
      route('local-a', 'big', 262144, 'destination'),
    ],
    hostTokens: 1000,
    cooling,
  })
  assert.deepEqual(ordered.map(routeKey), ['local-a/big'])
  assert.equal(rejected.length, 0, 'a cooling route is set aside, not declared unusable')
})

check('a cooldown is a preference, not a veto: when all are cooling they are still tried', () => {
  const cooling = new Map([['local-a/big', Date.now() + 60000]])
  const { ordered } = orderSummarizerRoutes({
    candidates: [route('local-a', 'big', 262144, 'destination')],
    hostTokens: 1000,
    cooling,
  })
  assert.deepEqual(ordered.map(routeKey), ['local-a/big'], 'a tunnel that came back must work without a restart')
})

check('a route too small to read the text is rejected with a reason, not tried', () => {
  const { ordered, rejected } = orderSummarizerRoutes({
    candidates: [
      route('tiny', 'model', 8192, 'destination'),
      route('wide', 'model', 262144, 'allowlist'),
    ],
    hostTokens: 120000,
  })
  assert.deepEqual(ordered.map(routeKey), ['wide/model'])
  assert.match(rejected[0].why, /cannot host 120000 tokens/)
})

check('a route that declares nothing is rejected rather than attempted', () => {
  const { ordered, rejected } = orderSummarizerRoutes({
    candidates: [route('unknown', 'model', 0, 'allowlist')],
    hostTokens: 1,
  })
  assert.equal(ordered.length, 0)
  assert.match(rejected[0].why, /no contextWindow/)
})

check('the route that answered last is tried first', () => {
  const { ordered } = orderSummarizerRoutes({
    candidates: [
      route('local-a', 'big', 262144, 'destination'),
      route('deepseek', 'chat', 128000, 'configured'),
    ],
    hostTokens: 1000,
    sticky: 'deepseek/chat',
  })
  assert.equal(routeKey(ordered[0]), 'deepseek/chat')
})

check('preference can be put on the session route instead of the destination', () => {
  const { ordered } = orderSummarizerRoutes({
    candidates: [
      route('local-a', 'big', 262144, 'destination'),
      route('local-b', 'old', 262144, 'answered'),
    ],
    hostTokens: 1000,
    preferred: 'answered',
  })
  assert.equal(routeKey(ordered[0]), 'local-b/old')
})

check('equal rank prefers the wider window', () => {
  const { ordered } = orderSummarizerRoutes({
    candidates: [
      route('a', 'small', 65536, 'allowlist'),
      route('b', 'wide', 1048576, 'allowlist'),
    ],
    hostTokens: 1000,
  })
  assert.deepEqual(ordered.map(routeKey), ['b/wide', 'a/small'])
})

check('one route never costs two attempts', () => {
  const merged = mergeCandidates([
    route('local-a', 'big', 262144, 'destination'),
    route('local-a', 'big', undefined, 'answered'),
    { source: 'allowlist' },
    route('deepseek', 'chat', 128000, 'allowlist'),
  ])
  assert.deepEqual(merged.map(routeKey), ['local-a/big', 'deepseek/chat'])
})

console.log(`${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
