// How the renderer's chats (src/renderer/src/chats.ts) are wired to the job queue: the real store and queue, a fake window.api.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import type { Api, Chat, DeslopOptions, JobEvent, JobInput } from '../src/shared/types.ts'
import type { ResultMessage } from '../src/renderer/src/messages.ts'

// Vite resolves "@shared/x" and extensionless imports in the renderer; Node needs to be told.
const shared = new URL('../src/shared/', import.meta.url).href
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith('@shared/')) return next(`${shared}${spec.slice(8)}.ts`, ctx)
    if (/^\.\.?\//.test(spec) && ctx.parentURL?.includes('/src/renderer/') && !spec.endsWith('.ts')) return next(`${spec}.ts`, ctx)
    return next(spec, ctx)
  }
})

const submits: { id: string; kind: 'detect' | 'deslop' | 'generate'; text: string; options?: DeslopOptions }[] = []
const cancels: string[] = []
const saved = new Map<string, Chat>()
let emit: (e: JobEvent) => void = () => {}
const submit = async (kind: 'detect' | 'deslop' | 'generate', text: string, options?: DeslopOptions) => {
  const id = `j${submits.length + 1}`
  submits.push({ id, kind, text, options })
  return id
}
const api = {
  jobs: {
    detect: (i: JobInput) => submit('detect', i.text),
    deslop: (i: JobInput, o: DeslopOptions) => submit('deslop', i.text, o),
    generate: (r: { prompt: string }) => submit('generate', r.prompt),
    cancel: async (id: string) => void cancels.push(id),
    onEvent: (cb: typeof emit) => ((emit = cb), () => {})
  },
  chats: {
    list: async () => [],
    load: async (id: string) => structuredClone(saved.get(id) ?? null),
    save: async (c: Chat) => void saved.set(c.id, structuredClone(c)),
    remove: async (id: string) => void saved.delete(id)
  }
}
Object.assign(globalThis, {
  window: { api: api as unknown as Api },
  localStorage: { getItem: () => null, setItem: () => {} },
  addEventListener: () => {}
})
const chats = await import('../src/renderer/src/chats.ts')
const { modelsStore } = await import('../src/renderer/src/store.ts')
modelsStore.set({ rewriterReady: true } as never)
await chats.initChats()

const tick = () => new Promise((r) => setTimeout(r, 0))
const OPTS: DeslopOptions = { preset: 'general', scope: 'flagged', target: 'both', rounds: 3, candidates: 1 }
const last = () => submits.at(-1)!
const start = async () => {
  await tick()
  emit({ type: 'started', jobId: last().id, kind: last().kind })
  return last()
}
const results = () => chats.messagesOf(chats.activeChat.get()).filter((m): m is ResultMessage => m.role === 'result')

test('a Write uses the options it was sent with, whatever the composer is set to when its draft is done', async () => {
  chats.newChat()
  const { setOptions } = await import('../src/renderer/src/store.ts')
  setOptions({ ...OPTS, scope: 'all', rounds: 5 })
  chats.send('write me a note', [], 'write', { ...OPTS, scope: 'all', rounds: 5 }, 'claude')
  const job = await start()
  // The next send, queued behind the draft, has other options.
  setOptions({ scope: 'flagged', rounds: 1 })
  chats.send('something else', [], 'deslop', { ...OPTS, rounds: 1 }, 'claude')
  emit({ type: 'done', jobId: job.id, kind: 'generate', text: 'Dear Sam', usage: [] })
  await tick()
  assert.equal(last().text, 'Dear Sam')
  assert.deepEqual(last().options, { ...OPTS, scope: 'all', rounds: 5 })
  assert.deepEqual(results().map((m) => m.mode), ['write', 'deslop', 'deslop'])
  assert.equal(results()[1].input.text, 'Dear Sam', 'right below its draft')
  await chats.deleteChat(chats.activeChat.get().id)
})

test('deleting the running chat stops its job, drops its queued ones, is not saved again, and another chat goes on', async () => {
  chats.newChat()
  const a = chats.activeChat.get().id
  chats.send('a1', [], 'detect', OPTS, 'claude')
  chats.send('a2', [], 'detect', OPTS, 'claude')
  const job = await start()
  chats.newChat()
  const b = chats.activeChat.get().id
  chats.send('b1', [], 'detect', OPTS, 'claude')
  assert.deepEqual([...chats.busyChats.get()].sort(), [a, b].sort())
  await chats.deleteChat(a)
  await tick()
  assert.ok(cancels.includes(job.id))
  assert.equal(last().text, 'b1')
  emit({ type: 'stage', jobId: job.id, stage: 'scoring' })
  emit({ type: 'cancelled', jobId: job.id })
  await start()
  await chats.renameChat(b, 'Renamed while running')
  emit({ type: 'error', jobId: last().id, message: 'no' })
  await tick()
  assert.equal(results()[0].status, 'error')
  assert.equal(chats.activeChat.get().title, 'Renamed while running')
  assert.deepEqual(chats.chatList.get().map((c) => c.id), [b])
  assert.equal(saved.has(a), false)
  assert.deepEqual(chats.queueState.get(), { current: null, queued: [], foreign: [] })
  assert.equal(chats.busyChats.get().size, 0)
})
