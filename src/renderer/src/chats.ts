import type { Chat, ChatMeta, DeslopOptions, ImportedFile, JobInput, WriterId } from '@shared/types'
import { chatMode } from '@shared/chat-mode'
import { api } from './api'
import { createStore, modelsStore, uiStore, type Mode } from './store'
import { uid } from './lib/format'
import type { Message, ResultMessage, UserMessage } from './messages'
import { createJobQueue, IDLE, interrupted, type Persist, type QueueState } from './queue'

export type { ResultMessage, UserMessage } from './messages'

const draft = (): Chat => ({ id: uid(), title: '', updatedAt: Date.now(), messages: [] })

export const chatList = createStore<ChatMeta[]>([])
export const activeChat = createStore<Chat>(draft())
/** The window's job queue and other callers' running jobs; see queue.ts. */
export const queueState = createStore<QueueState>(IDLE)
/** Chat ids with the window's queued or running jobs (not other callers'). Derived from queueState. */
export const busyChats = createStore<ReadonlySet<string>>(new Set())
/** The last failed save, cleared by the next successful one. */
export const saveError = createStore<{ chatId: string; message: string } | null>(null)

const cache = new Map<string, Chat>([[activeChat.get().id, activeChat.get()]])

export const messagesOf = (c: Chat): Message[] => c.messages as Message[]

let listening = false

export async function initChats(): Promise<void> {
  if (!listening) {
    listening = true
    api.jobs.onEvent(jobs.onEvent)
    addEventListener('pagehide', flushSaves)
  }
  chatList.set(await api.chats.list())
}

export function newChat(): void {
  const c = draft()
  cache.set(c.id, c)
  activeChat.set(c)
}

/** Loads a chat once; jobs that were in flight when it was last saved cannot resume, so they read as stopped. */
async function loadChat(id: string): Promise<Chat | null> {
  if (cache.has(id)) return cache.get(id)!
  const c = await api.chats.load(id)
  if (!c || cache.has(id)) return cache.get(id) ?? null
  c.messages = interrupted(messagesOf(c))
  cache.set(id, c)
  return c
}

let openSeq = 0

export async function openChat(id: string): Promise<void> {
  const seq = ++openSeq
  const c = await loadChat(id)
  if (c && seq === openSeq) activeChat.set(c)
}

export async function renameChat(id: string, title: string): Promise<void> {
  const c = await loadChat(id)
  if (!c || !title.trim()) return
  put({ ...c, title: title.trim() })
  await save(id)
}

/** Its queued jobs never run and its running job is stopped; the queue goes on with other chats' jobs. */
export async function deleteChat(id: string): Promise<void> {
  cache.delete(id)
  clearTimeout(saveTimers.get(id))
  saveTimers.delete(id)
  jobs.cancelChat(id)
  chatList.set((l) => l.filter((c) => c.id !== id))
  if (activeChat.get().id === id) newChat()
  await api.chats.remove(id)
}

// ---------- Persistence ----------

const saveTimers = new Map<string, ReturnType<typeof setTimeout>>()

function put(c: Chat): void {
  cache.set(c.id, c)
  if (activeChat.get().id === c.id) activeChat.set(c)
}

function scheduleSave(id: string): void {
  clearTimeout(saveTimers.get(id))
  saveTimers.set(id, setTimeout(() => void save(id), 400))
}

function flushSaves(): void {
  for (const id of saveTimers.keys()) void save(id)
}

async function save(id: string): Promise<void> {
  clearTimeout(saveTimers.get(id))
  saveTimers.delete(id)
  const c = cache.get(id)
  if (!c?.messages.length) return
  const mode = chatMode(c.messages)
  const meta: ChatMeta = mode ? { id, title: c.title, updatedAt: c.updatedAt, mode } : { id, title: c.title, updatedAt: c.updatedAt }
  chatList.set((l) => [meta, ...l.filter((m) => m.id !== id)].sort((a, b) => b.updatedAt - a.updatedAt))
  try {
    await api.chats.save(c)
    if (saveError.get()?.chatId === id) saveError.set(null)
  } catch (err) {
    saveError.set({ chatId: id, message: err instanceof Error ? err.message : String(err) })
  }
}

function patch(chatId: string, msgId: string, fn: (m: ResultMessage) => Partial<ResultMessage>, persist: Persist = 'later'): void {
  const c = cache.get(chatId)
  if (!c) return
  put({
    ...c,
    updatedAt: persist === 'none' ? c.updatedAt : Date.now(),
    messages: messagesOf(c).map((m) => (m.id === msgId && m.role === 'result' ? { ...m, ...fn(m) } : m))
  })
  if (persist === 'later') scheduleSave(chatId)
  if (persist === 'now') void save(chatId)
}

function append(chatId: string, msgs: Message[], title?: string): void {
  const c = cache.get(chatId)
  if (!c) return
  put({ ...c, title: c.title || title || 'Untitled', updatedAt: Date.now(), messages: [...c.messages, ...msgs] })
  scheduleSave(chatId)
}

// ---------- Sending ----------

const titleFrom = (text: string): string => {
  const words = text.trim().split(/\s+/).slice(0, 6).join(' ')
  return words.length > 48 ? `${words.slice(0, 48)}…` : words
}

export function send(text: string, files: ImportedFile[], mode: Mode, options: DeslopOptions, writer: WriterId): void {
  const chatId = activeChat.get().id
  const at = Date.now()
  if (mode === 'write') {
    const prompt = text.trim()
    if (!prompt) return
    const r = result('write', null, { text: prompt, preset: options.preset }, options, at, writer)
    append(chatId, [{ id: uid(), role: 'user', at, text: prompt, files: [] }, r], titleFrom(prompt))
    return jobs.enqueue(chatId, [r.id])
  }
  const ok = files.filter((f) => !f.error)
  const preset = options.preset
  const inputs: { source: string | null; input: JobInput }[] = ok.map((f) => ({ source: f.name, input: { text: f.text, preset, blocks: f.blocks } }))
  if (text.trim()) inputs.unshift({ source: null, input: { text: text.trim(), preset } })
  if (!inputs.length) return

  const user: UserMessage = { id: uid(), role: 'user', at, text: text.trim(), files: ok.map(({ name, kind, words, pages }) => ({ name, kind, words, pages })) }
  const results = inputs.map((i) => result(mode, i.source, i.input, options, at))
  append(chatId, [user, ...results], ok[0]?.name ?? titleFrom(text))
  jobs.enqueue(chatId, results.map((r) => r.id))
}

/** Re-run a result's input, as detect or deslop, appending a new result. */
export function rerun(chatId: string, from: ResultMessage, mode: Mode, options: DeslopOptions, input = from.input): void {
  const opts = mode === 'deslop' && from.mode === 'deslop' && from.options ? from.options : options
  const r = result(mode, from.source, input, opts, Date.now(), from.writer)
  append(chatId, [r])
  jobs.enqueue(chatId, [r.id])
}

const result = (mode: Mode, source: string | null, input: JobInput, options: DeslopOptions, at: number, writer?: WriterId): ResultMessage => ({
  id: uid(),
  role: 'result',
  at,
  mode,
  source,
  input,
  options: mode === 'detect' ? undefined : options,
  writer: mode === 'write' ? writer : undefined,
  status: 'queued'
})

// ---------- Job queue (queue.ts) ----------

function findResult(chatId: string, msgId: string): ResultMessage | undefined {
  const c = cache.get(chatId)
  return c && messagesOf(c).find((m): m is ResultMessage => m.id === msgId && m.role === 'result')
}

/**
 * A draft is finished: it goes on to the local deslop (or, without a rewriter model, to a check). The new result goes
 * right below its draft, above anything sent to the chat while the draft was being written.
 */
function followUp(chatId: string, draft: ResultMessage, text: string): ResultMessage | null {
  const c = cache.get(chatId)
  if (!c) return null
  const preset = draft.input.preset
  const mode: Mode = modelsStore.get()?.rewriterReady ? 'deslop' : 'detect'
  // The options the Write was sent with: the composer may since have been set up for the next send.
  const next = result(mode, null, { text, preset }, { ...(draft.options ?? uiStore.get().options), preset }, Date.now())
  const i = c.messages.findIndex((m) => (m as Message).id === draft.id)
  put({ ...c, updatedAt: Date.now(), messages: i < 0 ? [...c.messages, next] : c.messages.toSpliced(i + 1, 0, next) })
  scheduleSave(chatId)
  return next
}

const jobs = createJobQueue({
  jobs: api.jobs,
  find: findResult,
  patch,
  followUp,
  writer: () => uiStore.get().writer,
  publish: (s) => {
    queueState.set(s)
    const ids = new Set([...(s.current ? [s.current.chatId] : []), ...s.queued.map((t) => t.chatId)])
    const prev = busyChats.get()
    if (ids.size !== prev.size || [...ids].some((id) => !prev.has(id))) busyChats.set(ids)
  }
})

/** Stops one job: the running one, or a queued one (removed from the queue). */
export const cancelJob = (chatId: string, msgId: string): void => jobs.cancel(chatId, msgId)
/** Stops the chat's running job; its queued jobs stay. */
export const stopChat = (chatId: string): void => jobs.stop(chatId)
