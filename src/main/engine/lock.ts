// One engine per data folder, across processes. The desktop app and every headless MCP server share the models and the
// cache directory; a loaded model takes several GB, and each process would otherwise treat the other's llama-server as
// an orphan. Whoever holds this lock file may run servers. A process that needs the engine leaves a "wanted" note, and
// the holder hands over once it is idle.
import { mkdirSync, rmSync } from 'node:fs'
import { open, readFile, rename, rm, stat, utimes, writeFile, link } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { McpActivity } from '../../shared/types.ts'

export interface EngineGuard {
  /** Resolves once this process owns the engine. Rejects with the signal's reason when aborted. */
  acquire(signal: AbortSignal): Promise<void>
  release(): Promise<void>
  /** `cb` runs at every poll for as long as this process holds the lock and another one is waiting for it. */
  onWanted(cb: () => void): void
}

export interface EngineLockOptions {
  file: string
  /** How often a waiter retries and a holder looks for waiters. */
  pollMs?: number
  /** A lock whose owner is running but has not refreshed it for this long is taken over (pid reuse, a hung owner). */
  staleMs?: number
  pid?: number
  isAlive?: (pid: number) => boolean
}

interface Owner {
  pid: number
  token: string
}

const readOwner = async (file: string): Promise<Owner | null> => {
  try {
    const v = JSON.parse(await readFile(file, 'utf8')) as Partial<Owner>
    return Number.isInteger(v.pid) && typeof v.token === 'string' ? (v as Owner) : null
  } catch {
    return null
  }
}

const mtime = (file: string): Promise<number | null> => stat(file).then((s) => s.mtimeMs, () => null)

/** A waiter rewrites its note at every poll; an older one was left by a process that died. */
const noteFreshMs = (pollMs: number): number => Math.max(4 * pollMs, 2000)

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const POLL_MS = 500

const held = new Set<string>()
let hooked = false
/** A normal exit removes the lock right away; after a crash the dead pid makes it stale. */
function removeOnExit(file: string): void {
  held.add(file)
  if (hooked) return
  hooked = true
  process.on('exit', () => held.forEach((f) => rmSync(f, { force: true })))
}

export function createEngineLock(o: EngineLockOptions): EngineGuard {
  const pollMs = o.pollMs ?? POLL_MS
  const staleMs = o.staleMs ?? 60_000
  const pid = o.pid ?? process.pid
  const isAlive = o.isAlive ?? alive
  const token = randomBytes(8).toString('hex')
  const wantedFile = `${o.file}.wanted`
  let owned = false
  let watcher: NodeJS.Timeout | null = null
  let wantedCb: (() => void) | null = null

  /** Creates the lock file if there is none. Exclusive creation is atomic, so only one process succeeds. */
  async function create(): Promise<boolean> {
    try {
      const fh = await open(o.file, 'wx', 0o600)
      await fh.writeFile(JSON.stringify({ pid, token }))
      await fh.close()
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw e
    }
  }

  /** Removes a dead owner's lock. The rename decides which of several waiters removes it; if the file changed hands
   *  between the check and the rename, it is put back. */
  async function removeStale(seen: Owner | null): Promise<void> {
    const aside = `${o.file}.${pid}.${token}.stale`
    try {
      await rename(o.file, aside)
    } catch {
      return
    }
    const got = await readOwner(aside)
    if (got && got.token !== seen?.token) await link(aside, o.file).catch(() => {})
    await rm(aside, { force: true })
  }

  async function acquireOnce(signal: AbortSignal): Promise<void> {
    await Promise.resolve()
    mkdirSync(dirname(o.file), { recursive: true })
    let asked = false
    /** The owner's last refresh as we saw it, and for how many of our polls it has stayed the same. Polls are counted
     *  instead of time: after the computer sleeps, a clock says a healthy owner has been silent for hours. */
    let watch: { token: string; mtime: number; polls: number } | null = null
    try {
      for (;;) {
        signal.throwIfAborted()
        if (await create()) break
        const owner = await readOwner(o.file)
        if (owner && owner.token === token) break
        const m = await mtime(o.file)
        if (m === null) continue
        if (!watch || watch.token !== (owner?.token ?? '') || watch.mtime !== m) watch = { token: owner?.token ?? '', mtime: m, polls: 0 }
        else watch.polls++
        // A file without an owner is one being written right now, or the leftover of a crash in that instant.
        const dead = owner ? !isAlive(owner.pid) : watch.polls > 2
        if (dead || watch.polls > staleMs / pollMs) {
          await removeStale(owner)
          watch = null
          continue
        }
        // Rewritten at every poll: a note nobody refreshes is ignored, so a waiter that died does not evict anyone.
        await writeFile(wantedFile, JSON.stringify({ pid, token }), { mode: 0o600 }).catch(() => {})
        asked = true
        await sleep(pollMs, undefined, { signal }).catch(() => {})
      }
    } finally {
      if (asked && (await readOwner(wantedFile))?.token === token) await rm(wantedFile, { force: true }).catch(() => {})
    }
    owned = true
    removeOnExit(o.file)
    watcher = setInterval(() => void tick(), pollMs)
    watcher.unref()
  }

  /** Holder side: refresh the lock so waiters can tell we are running, and pass on a waiter's request. */
  async function tick(): Promise<void> {
    if (!owned) return
    const now = new Date()
    await utimes(o.file, now, now).catch(() => {})
    const note = await readOwner(wantedFile)
    const m = note && note.token !== token ? await mtime(wantedFile) : null
    if (owned && m !== null && Date.now() - m < noteFreshMs(pollMs) && isAlive(note!.pid)) wantedCb?.()
  }

  async function releaseOnce(): Promise<void> {
    if (!owned) return
    owned = false
    if (watcher) clearInterval(watcher)
    watcher = null
    held.delete(o.file)
    if ((await readOwner(o.file))?.token === token) await rm(o.file, { force: true }).catch(() => {})
  }

  // acquire() and release() run one at a time, in call order.
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn)
    chain = run.catch(() => {})
    return run
  }

  return {
    acquire: (signal) => serial(() => (owned ? Promise.resolve() : acquireOnce(signal))),
    release: () => serial(releaseOnce),
    onWanted: (cb) => {
      wantedCb = cb
    }
  }
}

export interface OtherOwnerOptions {
  file: string
  /** How often the two files are looked at. */
  intervalMs?: number
  pid?: number
  isAlive?: (pid: number) => boolean
}

/** Whether another live process has the engine, or waits for it. Reads the lock files, never writes them. */
export async function otherOwner(o: OtherOwnerOptions): Promise<McpActivity['otherProcess']> {
  const isAlive = o.isAlive ?? alive
  const other = (owner: Owner | null): boolean => !!owner && owner.pid !== (o.pid ?? process.pid) && isAlive(owner.pid)
  if (other(await readOwner(o.file))) return 'has'
  const wanted = `${o.file}.wanted`
  if (!other(await readOwner(wanted))) return null
  const m = await mtime(wanted)
  return m !== null && Date.now() - m < noteFreshMs(POLL_MS) ? 'wants' : null
}

/** Reports otherOwner() whenever it changes, until the returned function is called. */
export function followOtherOwner(o: OtherOwnerOptions, cb: (state: McpActivity['otherProcess']) => void): () => void {
  let last: McpActivity['otherProcess'] = null
  let busy = false
  let stopped = false
  const look = async (): Promise<void> => {
    if (busy) return
    busy = true
    const now = await otherOwner(o).finally(() => (busy = false))
    if (stopped || now === last) return
    last = now
    cb(now)
  }
  void look()
  const timer = setInterval(() => void look(), o.intervalMs ?? 2000)
  timer.unref()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}
