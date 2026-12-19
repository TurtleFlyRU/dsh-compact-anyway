/**
 * `/compactAnyway` argument tests. Run with the bundled Electron-as-node runtime:
 *   ELECTRON_RUN_AS_NODE=1 "DeepSeek Harness.exe" command.test.mjs
 *
 * The suite is small on purpose: the whole point is that an argument the parser does not
 * understand stops before anything is written, so the cases below are about refusals.
 */
import assert from 'node:assert/strict'
import { COMPACT_ANYWAY_USAGE, parseCompactAnywayInput } from './command.js'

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

check('bare command runs now and writes', () => {
  assert.deepEqual(parseCompactAnywayInput(''), { ok: true, dryRun: false, selection: null, unknown: [], usage: COMPACT_ANYWAY_USAGE })
  assert.equal(parseCompactAnywayInput('   ').dryRun, false)
})

check('a missing or non-string raw input means no arguments', () => {
  for (const value of [undefined, null, 0, {}, []]) {
    assert.equal(parseCompactAnywayInput(value).ok, true, `value ${String(value)}`)
    assert.equal(parseCompactAnywayInput(value).dryRun, false)
  }
})

check('dry has several accepted spellings, matched case-insensitively', () => {
  for (const token of ['dry', 'DRY', 'Dry', 'dry-run', '--dry-run', '-n', '-dry', 'plan']) {
    assert.equal(parseCompactAnywayInput(token).dryRun, true, token)
  }
})

check('a destination route is read as provider and model', () => {
  const parsed = parseCompactAnywayInput('wide-model/chat-big')
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.selection, { provider: 'wide-model', model: 'chat-big' })
})

check('the model keeps everything after the first slash', () => {
  assert.deepEqual(parseCompactAnywayInput('local/routing/deep.nested/id').selection
    , { provider: 'local', model: 'routing/deep.nested/id' })
})

check('route identifiers keep their case', () => {
  assert.deepEqual(parseCompactAnywayInput('Wide-Model/Chat-Big').selection, { provider: 'Wide-Model', model: 'Chat-Big' })
})

check('flag and route combine in either order', () => {
  for (const argument of ['dry local-a/big', 'local-a/big    dry']) {
    const parsed = parseCompactAnywayInput(argument)
    assert.equal(parsed.ok, true, argument)
    assert.equal(parsed.dryRun, true, argument)
    assert.deepEqual(parsed.selection, { provider: 'local-a', model: 'big' }, argument)
    assert.deepEqual(parsed.unknown, [], argument)
  }
})

check('a half-written route is refused, not guessed', () => {
  for (const argument of ['/model-only', 'provider-only/', '/']) {
    const parsed = parseCompactAnywayInput(argument)
    assert.equal(parsed.ok, false, argument)
    assert.equal(parsed.selection, null, argument)
  }
})

check('two different routes are refused rather than resolved to the last one', () => {
  const parsed = parseCompactAnywayInput('local-a/big local-b/old')
  assert.equal(parsed.ok, false)
  assert.deepEqual(parsed.unknown, ['local-b/old'])
})

check('an unknown word is refused with usage', () => {
  const parsed = parseCompactAnywayInput('everything')
  assert.equal(parsed.ok, false)
  assert.deepEqual(parsed.unknown, ['everything'])
  assert.match(parsed.usage, /^Usage: \/compactAnyway/)
})

check('a typo in the dry flag is refused instead of writing', () => {
  const parsed = parseCompactAnywayInput('dryy')
  assert.equal(parsed.ok, false, 'a mistyped flag must not silently mean "write"')
  assert.equal(parsed.dryRun, false)
})

check('several spaces and tabs are one separator', () => {
  assert.deepEqual(parseCompactAnywayInput('\tdry \t local-a/big \n').selection, { provider: 'local-a', model: 'big' })
})

check('a refused parse still reports every unknown token', () => {
  const parsed = parseCompactAnywayInput('wat --force local-a/big nope')
  assert.equal(parsed.ok, false)
  assert.deepEqual(parsed.unknown, ['wat', '--force', 'nope'])
  assert.deepEqual(parsed.selection, { provider: 'local-a', model: 'big' })
})

check('a half-written route next to a valid one is reported unknown', () => {
  const parsed = parseCompactAnywayInput('local-a/big /oops')
  assert.equal(parsed.ok, false)
  assert.deepEqual(parsed.unknown, ['/oops'])
})

console.log(`${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
