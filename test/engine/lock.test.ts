import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngineLock, followOtherOwner, otherOwner } from '../../src/main/engine/lock.ts'
import { tempDir } from './helpers.ts'

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms))
const signal = () => new AbortController().signal
const lockIn = (dir: string, extra: object = {}) => createEngineLock({ file: join(dir, 'engine.lock'), pollMs: 10, ...extra })
/** A pid that is certainly not running: one that has just exited. */
const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid

test('acquire creates the lock file, release removes it; both are idempotent', async () => {
  const dir = tempDir()
  const lock = lockIn(join(dir, 'not-yet-there'))
  await lock.acquire(signal())
  await lock.acquire(signal())
  const file = join(dir, 'not-yet-there', 'engine.lock')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid)
  await lock.release()
  await lock.release()
  assert.equal(existsSync(file), false)
})

test('a second owner waits until the first releases', async () => {
  const dir = tempDir()
  const [a, b] = [lockIn(dir), lockIn(dir)]
  await a.acquire(signal())
  let got = false
  const waiting = b.acquire(signal()).then(() => (got = true))
  await tick(60)
  assert.equal(got, false)
  await a.release()
  await waiting
  assert.equal(existsSync(join(dir, 'engine.lock.wanted')), false, 'the request is withdrawn once served')
  await b.release()
})

test('the holder is told while someone waits, and only then', async () => {
  const dir = tempDir()
  const [a, b] = [lockIn(dir), lockIn(dir)]
  let asked = 0
  a.onWanted(() => asked++)
  await a.acquire(signal())
  await tick(50)
  assert.equal(asked, 0)
  const waiting = b.acquire(signal())
  await tick(80)
  assert.ok(asked > 1, 'asked at every poll while the request stands')
  await a.release()
  await waiting
  const before = asked
  await tick(50)
  assert.equal(asked, before)
  await b.release()
})

test('an aborted wait gives up, withdraws its request and leaves the holder alone', async () => {
  const dir = tempDir()
  const [a, b] = [lockIn(dir), lockIn(dir)]
  await a.acquire(signal())
  const ac = new AbortController()
  const waiting = b.acquire(ac.signal)
  await tick(40)
  ac.abort(new Error('stop'))
  await assert.rejects(waiting, /stop/)
  assert.equal(existsSync(join(dir, 'engine.lock.wanted')), false)
  assert.equal(JSON.parse(readFileSync(join(dir, 'engine.lock'), 'utf8')).pid, process.pid)
  // b can still acquire later.
  await a.release()
  await b.acquire(signal())
  await b.release()
})

test('a lock left by a process that died is taken over at once', async () => {
  const dir = tempDir()
  writeFileSync(join(dir, 'engine.lock'), JSON.stringify({ pid: deadPid(), token: 'gone' }))
  const lock = lockIn(dir)
  await lock.acquire(signal())
  assert.equal(JSON.parse(readFileSync(join(dir, 'engine.lock'), 'utf8')).pid, process.pid)
  await lock.release()
})

test('a lock whose owner runs but never refreshes it (pid reuse) is taken over after the stale time', async () => {
  const dir = tempDir()
  writeFileSync(join(dir, 'engine.lock'), JSON.stringify({ pid: process.pid, token: 'someone-else' }))
  const lock = lockIn(dir, { staleMs: 150 })
  const t0 = performance.now()
  await lock.acquire(signal())
  assert.ok(performance.now() - t0 >= 100, 'not before the stale time')
  await lock.release()
})

test('a live holder that keeps refreshing is never treated as stale', async () => {
  const dir = tempDir()
  const [a, b] = [lockIn(dir), lockIn(dir, { staleMs: 60 })]
  await a.acquire(signal())
  const ac = new AbortController()
  let got = false
  const waiting = b.acquire(ac.signal).then(() => (got = true), () => {})
  await tick(250)
  assert.equal(got, false)
  ac.abort()
  await waiting
  await a.release()
})

test('an unreadable lock file (a crash while writing it) does not block forever', async () => {
  const dir = tempDir()
  writeFileSync(join(dir, 'engine.lock'), '')
  const lock = lockIn(dir)
  await lock.acquire(signal())
  await lock.release()
})

test('a request left by a waiter that died does not evict the holder', async () => {
  const dir = tempDir()
  const a = lockIn(dir)
  let asked = 0
  a.onWanted(() => asked++)
  await a.acquire(signal())
  writeFileSync(join(dir, 'engine.lock.wanted'), JSON.stringify({ pid: deadPid(), token: 'gone' }))
  await tick(60)
  assert.equal(asked, 0)
  await a.release()
})

test('several waiters: each gets the lock exactly once, never two at a time', async () => {
  const dir = tempDir()
  let holders = 0
  let max = 0
  await Promise.all(
    Array.from({ length: 5 }, async () => {
      const lock = lockIn(dir)
      await lock.acquire(signal())
      max = Math.max(max, ++holders)
      await tick(15)
      holders--
      await lock.release()
    })
  )
  assert.equal(max, 1)
  assert.equal(existsSync(join(dir, 'engine.lock')), false)
})

test('otherOwner: another live process that has or wants the engine, never this one or a dead one', async () => {
  const dir = tempDir()
  const file = join(dir, 'engine.lock')
  const put = (f: string, pid: number) => writeFileSync(f, JSON.stringify({ pid, token: 'x' }))
  const look = () => otherOwner({ file })
  assert.equal(await look(), null)
  put(file, process.pid)
  assert.equal(await look(), null, 'our own lock')
  put(`${file}.wanted`, process.ppid)
  assert.equal(await look(), 'wants')
  const old = new Date(Date.now() - 60_000)
  utimesSync(`${file}.wanted`, old, old)
  assert.equal(await look(), null, 'a note nobody refreshes')
  put(file, process.ppid)
  assert.equal(await look(), 'has')
  put(file, deadPid())
  assert.equal(await look(), null, 'left by a crash')
})

test('followOtherOwner reports changes only, and stops', async () => {
  const dir = tempDir()
  const file = join(dir, 'engine.lock')
  const seen: unknown[] = []
  const stop = followOtherOwner({ file, intervalMs: 5 }, (s) => seen.push(s))
  await tick(30)
  assert.deepEqual(seen, [])
  writeFileSync(file, JSON.stringify({ pid: process.ppid, token: 'x' }))
  while (!seen.length) await tick(5)
  await tick(30)
  rmSync(file)
  while (seen.length < 2) await tick(5)
  assert.deepEqual(seen, ['has', null])
  stop()
  writeFileSync(file, JSON.stringify({ pid: process.ppid, token: 'x' }))
  await tick(30)
  assert.equal(seen.length, 2)
})
