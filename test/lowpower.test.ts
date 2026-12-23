import assert from 'node:assert/strict'
import test from 'node:test'
import { lowPowerMode, parsePmset } from '../src/main/power.ts'
import { HINT_AFTER_MS, rewriteStart, shouldShowHint, type HintInput } from '../src/renderer/src/lib/lowpower.ts'

// `pmset -g` on a MacBook Pro that offers High Power Mode, with Low Power Mode on.
const POWERMODE = `System-wide power settings:
 SleepDisabled\t\t0
Currently in use:
 standby              1
 hibernatefile        /var/vm/sleepimage
 sleep                0 (sleep prevented by powerd)
 hibernatemode        3
 powermode            1
 womp                 1
`
const LOWPOWERMODE = (v: string) => `Currently in use:\n standby              1\n lowpowermode         ${v}\n hibernatemode        3\n`

test('pmset: lowpowermode and powermode are read, anything else is unknown', () => {
  assert.equal(parsePmset(POWERMODE), 'on')
  assert.equal(parsePmset(POWERMODE.replace('powermode            1', 'powermode            0')), 'off')
  assert.equal(parsePmset(POWERMODE.replace('powermode            1', 'powermode            2')), 'off')
  assert.equal(parsePmset(LOWPOWERMODE('1')), 'on')
  assert.equal(parsePmset(LOWPOWERMODE('0')), 'off')
  assert.equal(parsePmset(LOWPOWERMODE('7')), 'unknown')
  assert.equal(parsePmset('Currently in use:\n standby 1\n'), 'unknown')
  assert.equal(parsePmset(''), 'unknown')
})

test('pmset: the runner is only called on macOS, and a failure is unknown', async () => {
  let calls = 0
  const run = async () => (calls++, LOWPOWERMODE('1'))
  assert.equal(await lowPowerMode(run, 'darwin'), 'on')
  assert.equal(await lowPowerMode(run, 'win32'), 'unknown')
  assert.equal(await lowPowerMode(run, 'linux'), 'unknown')
  assert.equal(calls, 1)
  assert.equal(await lowPowerMode(() => Promise.reject(new Error('ENOENT')), 'darwin'), 'unknown')
})

const long: HintInput = { platform: 'darwin', dismissed: false, shownThisRun: false, lowPower: 'off', rewritingMs: HINT_AFTER_MS }
const show = (patch: Partial<HintInput>) => shouldShowHint({ ...long, ...patch })

test('hint: shows on macOS during a long rewrite', () => {
  assert.equal(show({}), true)
  assert.equal(show({ rewritingMs: 3 * 60_000 }), true)
})

test('hint: never on other platforms', () => {
  assert.equal(show({ platform: 'win32' }), false)
  assert.equal(show({ platform: 'linux' }), false)
})

test('hint: never after a dismissal, and once per run', () => {
  assert.equal(show({ dismissed: true }), false)
  assert.equal(show({ shownThisRun: true }), false)
})

test('hint: not when Low Power Mode is on; shown when it cannot be told', () => {
  assert.equal(show({ lowPower: 'on' }), false)
  assert.equal(show({ lowPower: 'unknown' }), true)
})

test('hint: not for short or absent rewrites', () => {
  assert.equal(show({ rewritingMs: null }), false)
  assert.equal(show({ rewritingMs: 0 }), false)
  assert.equal(show({ rewritingMs: HINT_AFTER_MS - 1 }), false)
})

test('rewrite clock: starts at the first busy rewriter, survives the slot dropping back, ends with the job', () => {
  let r = rewriteStart(null, 'off', 'a', 0)
  assert.equal(r, null, 'detect-only work does not start it')
  r = rewriteStart(r, 'busy', 'a', 1000)
  assert.deepEqual(r, { job: 'a', since: 1000 })
  // Between requests and rounds the slot is ready or off while the detector rescores.
  for (const status of ['ready', 'off', 'loading', 'busy'] as const) r = rewriteStart(r, status, 'a', 5000)
  assert.deepEqual(r, { job: 'a', since: 1000 })
  assert.equal(rewriteStart(r, 'busy', null, 9000), null)
  assert.equal(rewriteStart(null, 'busy', null, 9000), null)
})

test('rewrite clock: a queued job that follows directly does not inherit it', () => {
  const short = rewriteStart(null, 'busy', 'short rewrite', 1000)
  assert.equal(rewriteStart(short, 'ready', 'long check', 5000), null, 'a check has no rewrite to time')
  assert.deepEqual(rewriteStart(short, 'busy', 'next rewrite', 5000), { job: 'next rewrite', since: 5000 })
})
