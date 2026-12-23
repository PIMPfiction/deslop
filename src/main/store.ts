// Settings, chats and the token-usage ledger, persisted as JSON under one directory.
import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Chat, ChatMeta, PresetId, Settings, Usage, UsageDay, UsageSource, UsageSummary, WriterId } from '@shared/types'
import { DEFAULT_SETTINGS, PRESETS } from '../shared/types.ts'
import { chatMode, isChatMode } from '../shared/chat-mode.ts'

export interface UsageInput {
  source: UsageSource
  model: string
  input: number
  output: number
  cached?: number
  costUsd?: number | null
}

type Obj = Record<string, unknown>

const ID = /^[A-Za-z0-9_-]{1,128}$/
const SOURCES: UsageSource[] = ['ecoslop', 'ecohuman', 'claude', 'codex']
const WRITERS: WriterId[] = ['claude', 'codex']
const USAGE_WRITE_MS = 2000
const USAGE_EMIT_MS = 250
const USAGE_KEY = '\0usage'
const USAGE_FOLLOW_MS = 2000
const LOCK_TRIES = 150
const LOCK_WAIT_MS = 20
const LOCK_STALE_MS = 5000

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const oneOf = <T>(v: unknown, options: readonly T[], fallback: T): T => (options.includes(v as T) ? (v as T) : fallback)
const int = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0)

function endpoint(v: unknown, fallback: string): string {
  if (typeof v !== 'string') return fallback
  try {
    const url = new URL(v.trim())
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href.replace(/\/+$/, '') : fallback
  } catch {
    return fallback
  }
}

/** Builds valid settings from untrusted input; anything invalid falls back to `base`. */
function sanitize(raw: unknown, base: Settings): Settings {
  const r = isObj(raw) ? raw : {}
  const d = isObj(r.deslop) ? r.deslop : {}
  const b = base.deslop
  return {
    theme: oneOf(r.theme, ['system', 'light', 'dark'] as const, base.theme),
    gpu: oneOf(r.gpu, ['auto', 'off'] as const, base.gpu),
    keepLoaded: typeof r.keepLoaded === 'boolean' ? r.keepLoaded : base.keepLoaded,
    hfEndpoint: endpoint(r.hfEndpoint, base.hfEndpoint),
    mcp: typeof r.mcp === 'boolean' ? r.mcp : base.mcp,
    autoUpdate: typeof r.autoUpdate === 'boolean' ? r.autoUpdate : base.autoUpdate,
    writer: oneOf(r.writer, WRITERS, base.writer),
    deslop: {
      preset: oneOf<PresetId>(d.preset, PRESETS.map((p) => p.id), b.preset),
      scope: oneOf(d.scope, ['flagged', 'all'] as const, b.scope),
      target: oneOf(d.target, ['both', 'gz5', 'pg41'] as const, b.target),
      rounds: int(d.rounds, 1, 5, b.rounds),
      candidates: int(d.candidates, 1, 4, b.candidates)
    }
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** A chat's index entry; `mode` is left out, not undefined, when the messages give none. */
function chatMeta(id: string, title: string, updatedAt: number, messages: unknown): ChatMeta {
  const mode = chatMode(messages)
  return mode ? { id, title, updatedAt, mode } : { id, title, updatedAt }
}

async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

let tmpSeq = 0
const tmpName = (path: string) => `${path}.${process.pid}.${++tmpSeq}.tmp`

// Windows can briefly refuse a rename while another process (indexer, antivirus) has the target open.
const RENAME_RETRIES = 4
const retryable = (e: unknown, attempt: number) =>
  attempt < RENAME_RETRIES && ['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')

function writeJsonSync(path: string, value: unknown): void {
  const tmp = tmpName(path)
  writeFileSync(tmp, JSON.stringify(value))
  for (let attempt = 0; ; attempt++) {
    try {
      return renameSync(tmp, path)
    } catch (e) {
      if (!retryable(e, attempt)) {
        rmSync(tmp, { force: true })
        throw e
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1))
    }
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const tmp = tmpName(path)
  await writeFile(tmp, JSON.stringify(value))
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(tmp, path)
    } catch (e) {
      if (!retryable(e, attempt)) {
        await rm(tmp, { force: true })
        throw e
      }
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)))
    }
  }
}

const dayKey = (t: number) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function addTo(list: Usage[], u: Usage): void {
  const row = list.find((r) => r.source === u.source && r.model === u.model)
  if (!row) return void list.push({ ...u })
  row.calls += u.calls
  row.input += u.input
  row.output += u.output
  row.cached += u.cached
  if (u.costUsd !== null) row.costUsd = (row.costUsd ?? 0) + u.costUsd
}

function readUsage(raw: unknown): Map<string, Usage[]> {
  const days = new Map<string, Usage[]>()
  const src = isObj(raw) && isObj(raw.days) ? raw.days : {}
  for (const [day, rows] of Object.entries(src)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Array.isArray(rows)) continue
    const list: Usage[] = []
    for (const r of rows)
      if (isObj(r) && SOURCES.includes(r.source as UsageSource) && typeof r.model === 'string')
        addTo(list, {
          source: r.source as UsageSource,
          model: r.model,
          calls: count(r.calls),
          input: count(r.input),
          output: count(r.output),
          cached: count(r.cached),
          costUsd: typeof r.costUsd === 'number' && Number.isFinite(r.costUsd) ? r.costUsd : null
        })
    if (list.length) days.set(day, list)
  }
  return days
}

/** Runs `fn` while holding the lock file, so two processes do not read and rewrite the same file at once. The lock
 *  is held for milliseconds; one left by a crash is removed, and after a few seconds of waiting `fn` runs anyway. */
async function withFileLock<T>(lock: string, fn: () => Promise<T>): Promise<T> {
  let held = false
  for (let i = 0; i < LOCK_TRIES && !held; i++) {
    try {
      await (await open(lock, 'wx')).close()
      held = true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') break
      const age = Date.now() - (await stat(lock).then((st) => st.mtimeMs, () => Date.now()))
      if (age > LOCK_STALE_MS) await rm(lock, { force: true })
      else await new Promise((r) => setTimeout(r, LOCK_WAIT_MS))
    }
  }
  try {
    return await fn()
  } finally {
    if (held) await rm(lock, { force: true })
  }
}

const copyUsage = (from: Map<string, Usage[]>): Map<string, Usage[]> => new Map([...from].map(([d, rows]) => [d, rows.map((r) => ({ ...r }))]))

function mergeUsage(into: Map<string, Usage[]>, from: Map<string, Usage[]>): Map<string, Usage[]> {
  for (const [day, rows] of from) {
    const list = into.get(day) ?? []
    into.set(day, list)
    for (const r of rows) addTo(list, r)
  }
  return into
}

const fileStamp = (path: string): Promise<string> => stat(path).then((st) => `${st.mtimeMs}:${st.size}`, () => '')

export class Store extends EventEmitter<{ usage: [UsageSummary] }> {
  readonly #dir: string
  readonly #chats: string
  readonly #now: () => number
  #settings: Settings
  #index: Promise<Map<string, ChatMeta>> | null = null
  readonly #queues = new Map<string, Promise<unknown>>()
  /** The ledger as last seen on disk, plus `#pending`. Other Deslop processes (headless MCP servers) add to the same file. */
  #usage: Map<string, Usage[]>
  /** Calls recorded here that are not on disk yet. */
  #pending = new Map<string, Usage[]>()
  /** The ledger was cleared here and the file has not been emptied yet. */
  #cleared = false
  /** usage.json as this store last read or wrote it. */
  #usageStamp = ''
  #usageWrite: NodeJS.Timeout | null = null
  #usageEmit: NodeJS.Timeout | null = null

  /** `now` is injectable so usage day boundaries can be tested. */
  constructor(dir: string, now: () => number = Date.now) {
    super()
    this.#dir = dir
    this.#chats = join(dir, 'chats')
    this.#now = now
    mkdirSync(this.#chats, { recursive: true })
    this.#settings = sanitize(readJson(join(dir, 'settings.json')), DEFAULT_SETTINGS)
    this.#usage = readUsage(readJson(join(dir, 'usage.json')))
  }

  // ---------- Settings ----------

  settings(): Settings {
    return structuredClone(this.#settings)
  }

  setSettings(patch: Partial<Settings>): Settings {
    const cur = this.#settings
    const p: Obj = isObj(patch) ? patch : {}
    this.#settings = sanitize({ ...cur, ...p, deslop: { ...cur.deslop, ...(isObj(p.deslop) ? p.deslop : {}) } }, cur)
    writeJsonSync(join(this.#dir, 'settings.json'), this.#settings)
    return this.settings()
  }

  // ---------- Chats ----------

  async listChats(): Promise<ChatMeta[]> {
    return [...(await this.#loadIndex()).values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async loadChat(id: string): Promise<Chat | null> {
    if (!ID.test(id)) return null
    const chat = await readJsonFile(this.#chatPath(id))
    return isObj(chat) && chat.id === id && Array.isArray(chat.messages) ? (chat as unknown as Chat) : null
  }

  saveChat(chat: Chat): Promise<void> {
    if (!isObj(chat) || typeof chat.id !== 'string' || !ID.test(chat.id)) return Promise.reject(new Error('Invalid chat id'))
    const meta = chatMeta(
      chat.id,
      typeof chat.title === 'string' ? chat.title : '',
      Number.isFinite(chat.updatedAt) ? chat.updatedAt : this.#now(),
      chat.messages
    )
    // The mode is derived here, never taken from the renderer.
    const { mode: _sent, ...rest } = chat
    const record = { ...rest, ...meta, messages: Array.isArray(chat.messages) ? chat.messages : [] }
    return this.#serial(chat.id, async () => {
      await writeJson(this.#chatPath(chat.id), record)
      ;(await this.#loadIndex()).set(chat.id, meta)
      await this.#saveIndex()
    })
  }

  removeChat(id: string): Promise<void> {
    if (!ID.test(id)) return Promise.resolve()
    return this.#serial(id, async () => {
      await rm(this.#chatPath(id), { force: true })
      if ((await this.#loadIndex()).delete(id)) await this.#saveIndex()
    })
  }

  #chatPath(id: string): string {
    return join(this.#chats, `${id}.json`)
  }

  /** Runs tasks with the same key one after another. */
  #serial<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (this.#queues.get(key) ?? Promise.resolve()).then(task)
    const tail = run.catch(() => {})
    this.#queues.set(key, tail)
    void tail.then(() => this.#queues.get(key) === tail && this.#queues.delete(key))
    return run
  }

  #saveIndex(): Promise<void> {
    return this.#serial('\0index', async () =>
      writeJson(join(this.#chats, 'index.json'), [...(await this.#loadIndex()).values()])
    )
  }

  /**
   * The index is trusted only if it names exactly the chat files on disk; otherwise it is rebuilt.
   * Entries written before chats had a mode get it from their chat file once, and the index is rewritten.
   */
  #loadIndex(): Promise<Map<string, ChatMeta>> {
    return (this.#index ??= (async () => {
      const ids = (await readdir(this.#chats))
        .filter((f) => f.endsWith('.json') && f !== 'index.json')
        .map((f) => f.slice(0, -5))
        .filter((id) => ID.test(id))
      const indexPath = join(this.#chats, 'index.json')
      const stored = await readJsonFile(indexPath)
      const index = new Map<string, ChatMeta>()
      if (Array.isArray(stored))
        for (const m of stored)
          if (isObj(m) && typeof m.id === 'string' && typeof m.title === 'string' && typeof m.updatedAt === 'number')
            index.set(m.id, { id: m.id, title: m.title, updatedAt: m.updatedAt, ...(isChatMode(m.mode) && { mode: m.mode }) })
      if (index.size === ids.length && ids.every((id) => index.has(id))) {
        let filled = false
        for (const meta of index.values()) {
          if (meta.mode) continue
          const mode = chatMode((await this.loadChat(meta.id))?.messages)
          if (!mode) continue
          meta.mode = mode
          filled = true
        }
        // Written here, not through #saveIndex, which waits for this very promise.
        if (filled) await writeJson(indexPath, [...index.values()]).catch(() => {})
        return index
      }
      index.clear()
      for (const id of ids) {
        const chat = await this.loadChat(id)
        if (chat) index.set(id, chatMeta(id, String(chat.title ?? ''), Number(chat.updatedAt) || 0, chat.messages))
      }
      return index
    })())
  }

  // ---------- Token usage ----------

  /** Records one model call. */
  addUsage(u: UsageInput): void {
    if (!SOURCES.includes(u.source) || typeof u.model !== 'string') return
    const day = dayKey(this.#now())
    const cost = u.costUsd
    const row: Usage = {
      source: u.source,
      model: u.model,
      calls: 1,
      input: count(u.input),
      output: count(u.output),
      cached: count(u.cached),
      costUsd: typeof cost === 'number' && Number.isFinite(cost) ? cost : null
    }
    mergeUsage(this.#usage, new Map([[day, [row]]]))
    mergeUsage(this.#pending, new Map([[day, [row]]]))
    this.#usageChanged()
  }

  usage(): UsageSummary {
    const today = dayKey(this.#now())
    const since = (n: number) => {
      const d = new Date(this.#now())
      d.setDate(d.getDate() - (n - 1))
      return dayKey(d.getTime())
    }
    const [from7, from30] = [since(7), since(30)]
    const sum = (keep: (day: string) => boolean) => {
      const out: Usage[] = []
      for (const [day, rows] of this.#usage) if (keep(day)) for (const r of rows) addTo(out, r)
      return out
    }
    const days: UsageDay[] = [...this.#usage.keys()]
      .filter((d) => d <= today)
      .sort()
      .map((day) => ({ day, usage: this.#usage.get(day)!.map((r) => ({ ...r })) }))
    return {
      today: sum((d) => d === today),
      last7: sum((d) => d >= from7 && d <= today),
      last30: sum((d) => d >= from30 && d <= today),
      all: sum(() => true),
      days
    }
  }

  clearUsage(): void {
    this.#usage.clear()
    this.#pending.clear()
    this.#cleared = true
    this.#usageChanged()
  }

  /** Writes pending usage now and waits for any write in flight; call before quitting. */
  async flush(): Promise<void> {
    if (this.#usageWrite) {
      clearTimeout(this.#usageWrite)
      this.#usageWrite = null
      await this.#writeUsage()
    } else {
      await this.#queues.get(USAGE_KEY)
    }
  }

  /** Picks up what other Deslop processes add to the ledger, emitting 'usage' when it changed. Returns a stop function. */
  followUsage(intervalMs = USAGE_FOLLOW_MS): () => void {
    const file = join(this.#dir, 'usage.json')
    let busy = false
    const timer = setInterval(async () => {
      if (busy || this.#cleared) return
      busy = true
      try {
        const stamp = await fileStamp(file)
        if (stamp === this.#usageStamp) return
        const disk = readUsage(await readJsonFile(file))
        if (this.#cleared) return
        this.#usageStamp = stamp
        this.#usage = mergeUsage(disk, this.#pending)
        this.emit('usage', this.usage())
      } finally {
        busy = false
      }
    }, intervalMs)
    timer.unref()
    return () => clearInterval(timer)
  }

  /** Adds this store's new calls to the file, under a lock and on top of what is there now: the app and headless
   *  servers share the ledger, and none of them may write back an old copy of it. */
  #writeUsage(): Promise<void> {
    const file = join(this.#dir, 'usage.json')
    return this.#serial(USAGE_KEY, () =>
      withFileLock(`${file}.lock`, async () => {
        const [pending, cleared] = [this.#pending, this.#cleared]
        this.#pending = new Map()
        this.#cleared = false
        try {
          const disk = mergeUsage(cleared ? new Map<string, Usage[]>() : readUsage(await readJsonFile(file)), pending)
          await writeJson(file, { days: Object.fromEntries(disk) })
          this.#usageStamp = await fileStamp(file)
          // Calls recorded while the file was being written are still only here.
          if (!this.#cleared) this.#usage = mergeUsage(copyUsage(disk), this.#pending)
        } catch (e) {
          this.#pending = mergeUsage(pending, this.#pending)
          this.#cleared ||= cleared
          throw e
        }
      })
    )
  }

  #usageChanged(): void {
    this.#usageWrite ??= setTimeout(() => {
      this.#usageWrite = null
      void this.#writeUsage().catch(() => {})
    }, USAGE_WRITE_MS)
    this.#usageEmit ??= setTimeout(() => {
      this.#usageEmit = null
      this.emit('usage', this.usage())
    }, USAGE_EMIT_MS)
  }
}
