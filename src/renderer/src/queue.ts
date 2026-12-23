// The window's job queue: which Detect, Deslop and Write job runs next, and what each queued result card shows.
//
// Where the queue of record lives. Two queues, each the record for its own scope:
// - This module orders the window's jobs. It hands the pipeline one window job at a time, so it alone decides which
//   window job runs next: FIFO across all chats, except that the Deslop (or Detect) that follows a Write draft goes to the
//   front, right after its draft. Cancelling one queued job is local and instant.
// - The pipeline (src/main/pipeline/index.ts) orders everything that uses the models: the window's one job and the MCP
//   server's jobs, FIFO. So an MCP call that arrives while a window job runs goes after it, but before the window's next
//   job (even the Deslop that follows a draft); and a window job handed over while an MCP job runs waits behind it. That
//   wait is visible: the job is `waiting` until the pipeline's `started` event for it arrives.
// Neither survives a reload or quit. The main process cancels the window's job when the window reloads, closes or quits,
// its `cancelled` event drops the rest of this queue, and results saved as queued or running read as stopped when their
// chat is loaded again (`interrupted`), with "Run again".
//
// No window, React or DOM here: the api, the chat store and where to publish the state are passed in, so every case runs
// under `node --test` (test/window-queue.test.ts). src/renderer/src/chats.ts wires it to the real ones.
import type { Api, JobEvent, Usage, WriterId } from '@shared/types'
import type { Message, ResultMessage } from './messages'

export type Persist = 'none' | 'later' | 'now'

export interface QueueEntry {
  chatId: string
  msgId: string
}

/** What the interface reads; a new object after every change. */
export interface QueueState {
  /** The window's job that has been handed to the pipeline. `waiting` until the pipeline has started it. */
  current: (QueueEntry & { waiting: boolean }) | null
  /** The window's jobs not handed over yet, in the order they will run. */
  queued: readonly QueueEntry[]
  /**
   * Other callers' jobs (the MCP server's) that are using the models: ids seen in an event, not yet in a terminal one.
   * The window learns of one from its events, so one that started before the window loaded shows up at its next event.
   */
  foreign: readonly string[]
}

export const IDLE: QueueState = { current: null, queued: [], foreign: [] }

export interface QueueDeps {
  jobs: Pick<Api['jobs'], 'detect' | 'deslop' | 'generate' | 'cancel'>
  /** The result message, or undefined when it or its chat is gone. */
  find(chatId: string, msgId: string): ResultMessage | undefined
  /** Updates a result in place; does nothing when it or its chat is gone. */
  patch(chatId: string, msgId: string, fn: (m: ResultMessage) => Partial<ResultMessage>, persist: Persist): void
  /** A Write draft is done: appends the result that deslops (or checks) it and returns it, or null when the chat is gone. */
  followUp(chatId: string, draft: ResultMessage, text: string): ResultMessage | null
  /** The writer for an older Write result saved without one. */
  writer(): WriterId
  publish(state: QueueState): void
}

export interface JobQueue {
  /** Adds results (already appended to their chat, status queued) to the end of the queue, in order. */
  enqueue(chatId: string, msgIds: readonly string[]): void
  /** Stops one job: the running one (the next starts at once) or a queued one (removed; the others keep their order). */
  cancel(chatId: string, msgId: string): void
  /** Stops a chat's running job, if it has one. Its queued jobs stay queued. */
  stop(chatId: string): void
  /** Drops every job of a chat, running or queued, before the chat is deleted. */
  cancelChat(chatId: string): void
  /** Every job event from the main process, the window's own and other callers'. */
  onEvent(e: JobEvent): void
  state(): QueueState
}

interface Task extends QueueEntry {
  jobId?: string
  /** The pipeline's `started` event for it has arrived. */
  started: boolean
}

const isTerminal = (e: JobEvent): boolean => e.type === 'done' || e.type === 'error' || e.type === 'cancelled'
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err)) || 'Something went wrong.'

export function createJobQueue(deps: QueueDeps): JobQueue {
  const queue: Task[] = []
  let current: Task | null = null
  /** Submits whose job id has not come back yet. */
  let submitting = 0
  /** Events with an unknown job id that arrived while a submit was in flight: they may be that job's own. */
  let unclaimed: JobEvent[] = []
  /** The window's own job ids that no result listens to any more (stopped, or their chat deleted): late events are dropped. */
  const retired = new Set<string>()
  const foreign = new Set<string>()

  let snapshot: QueueState = IDLE
  function publish(): void {
    snapshot = {
      current: current && { chatId: current.chatId, msgId: current.msgId, waiting: !current.started },
      queued: queue.map(({ chatId, msgId }) => ({ chatId, msgId })),
      foreign: [...foreign]
    }
    deps.publish(snapshot)
  }

  function enqueue(chatId: string, msgIds: readonly string[]): void {
    queue.push(...msgIds.map((msgId) => ({ chatId, msgId, started: false })))
    pump()
  }

  /** Hands the next job to the pipeline when none is there. Skips jobs whose result or chat is gone. */
  function pump(): void {
    while (!current && queue.length) {
      const task = queue.shift()!
      const msg = deps.find(task.chatId, task.msgId)
      if (msg) {
        current = task
        submit(task, msg)
      }
    }
    publish()
  }

  function submit(task: Task, msg: ResultMessage): void {
    // Counted first: the api may deliver the job's first events during the call itself, before the id comes back.
    submitting++
    let id: Promise<string>
    try {
      id =
        msg.mode === 'write'
          ? deps.jobs.generate({ prompt: msg.input.text, preset: msg.input.preset, writer: msg.writer ?? deps.writer() })
          : msg.mode === 'detect'
            ? deps.jobs.detect(msg.input)
            : deps.jobs.deslop(msg.input, msg.options!)
    } catch (err) {
      id = Promise.reject(err)
    }
    id.then(
      (jobId) => claimed(task, jobId),
      (err) => {
        settled()
        finish(task, { status: 'error', error: message(err) })
      }
    )
  }

  /** The job id is back: the buffered events with it are this job's. */
  function claimed(task: Task, jobId: string): void {
    task.jobId = jobId
    // The window's own job is never another caller's, whatever was seen of it before.
    if (foreign.delete(jobId)) publish()
    const mine = unclaimed.filter((e) => e.jobId === jobId)
    unclaimed = unclaimed.filter((e) => e.jobId !== jobId)
    settled()
    if (task !== current) {
      // Stopped, or its chat deleted, before the id came back: stop it in the pipeline too, unless it already ended.
      if (!mine.some(isTerminal)) {
        retired.add(jobId)
        cancelInMain(jobId)
      }
      return
    }
    for (const e of mine) if (task === current) apply(task, e)
  }

  /** A submit came back. With none left in flight, the events nobody claimed belong to other callers. */
  function settled(): void {
    submitting--
    if (submitting > 0) return
    const rest = unclaimed
    unclaimed = []
    rest.forEach(track)
  }

  function onEvent(e: JobEvent): void {
    if (retired.has(e.jobId)) {
      if (isTerminal(e)) retired.delete(e.jobId)
    } else if (current?.jobId === e.jobId) apply(current, e)
    else if (submitting > 0) unclaimed.push(e)
    else track(e)
  }

  /** Another caller's job (the MCP server's): it uses the models from its first event to its terminal one. */
  function track(e: JobEvent): void {
    const had = foreign.has(e.jobId)
    if (isTerminal(e)) foreign.delete(e.jobId)
    else foreign.add(e.jobId)
    if (had !== foreign.has(e.jobId)) publish()
  }

  /** A listener bug must not leave `current` set: that would stall the queue for good. */
  function apply(task: Task, e: JobEvent): void {
    try {
      update(task, e)
    } catch (err) {
      finish(task, { status: 'error', error: message(err) })
    }
  }

  function update(task: Task, e: JobEvent): void {
    const { chatId, msgId } = task
    const set = (fn: (m: ResultMessage) => Partial<ResultMessage>) => deps.patch(chatId, msgId, fn, 'none')
    if (!task.started && !isTerminal(e)) {
      task.started = true
      deps.patch(chatId, msgId, () => ({ status: 'running' }), 'later')
      publish()
    }
    switch (e.type) {
      case 'started':
        return
      case 'stage':
        // A rescoring pass means any unaccepted preview was discarded.
        return set((m) => ({ progress: { stage: e.stage, round: e.round, done: e.done, total: e.total }, live: e.stage === 'rescoring' ? undefined : m.live }))
      case 'analysis':
        return set(() => ({ analysis: e.analysis, live: undefined }))
      case 'draft':
        return set(() => ({ draft: e.text }))
      case 'delta':
        return set(() => ({ live: { segmentId: e.segmentId, text: e.text } }))
      case 'segment':
        return set((m) => ({
          live: undefined,
          analysis: m.analysis && {
            ...m.analysis,
            segments: m.analysis.segments.map((s) => (s.id === e.segmentId ? { ...s, text: e.text, score: e.score } : s))
          }
        }))
      case 'usage':
        return set(() => ({ usage: e.usage }))
      case 'done':
        if (e.kind === 'generate') return written(task, e.text, e.usage)
        return e.kind === 'detect'
          ? finish(task, { status: 'done', analysis: e.analysis, usage: e.usage })
          : finish(task, { status: 'done', result: e.result, analysis: undefined, usage: e.usage })
      case 'cancelled':
        // The window drops the events of a job it stopped itself, so this is the main process ending the window's jobs: a
        // quit or a reload. Handing over the next one would start it, and load a model, in an app that is going away.
        while (queue.length) unqueue(queue.length - 1)
        return finish(task, { status: 'cancelled' })
      case 'error':
        return finish(task, { status: 'error', error: e.message })
    }
  }

  /** A draft is finished: what deslops it runs next, ahead of the queue. Nothing follows when its chat is gone. */
  function written(task: Task, text: string, usage: Usage[]): void {
    const draft = deps.find(task.chatId, task.msgId)
    const next = draft ? deps.followUp(task.chatId, draft, text) : null
    if (next) queue.unshift({ chatId: task.chatId, msgId: next.id, started: false })
    finish(task, { status: 'done', draft: text, usage })
  }

  /** Ends the running job and hands over the next, even if updating its result fails. */
  function finish(task: Task, p: Partial<ResultMessage>): void {
    if (task !== current) return
    current = null
    try {
      deps.patch(task.chatId, task.msgId, () => ({ ...p, live: undefined, progress: undefined }), 'now')
    } finally {
      pump()
    }
  }

  function cancelInMain(jobId: string): void {
    Promise.resolve()
      .then(() => deps.jobs.cancel(jobId))
      .catch(() => undefined)
  }

  /** Stops the running job here at once; the pipeline is told, and its late events are dropped. */
  function stopCurrent(): void {
    const task = current!
    if (task.jobId) {
      retired.add(task.jobId)
      cancelInMain(task.jobId)
    }
    finish(task, { status: 'cancelled' })
  }

  function unqueue(i: number): void {
    const [t] = queue.splice(i, 1)
    deps.patch(t.chatId, t.msgId, () => ({ status: 'cancelled' }), 'later')
  }

  return {
    enqueue,
    cancel(chatId, msgId) {
      if (current?.chatId === chatId && current.msgId === msgId) return stopCurrent()
      const i = queue.findIndex((t) => t.chatId === chatId && t.msgId === msgId)
      if (i < 0) return
      unqueue(i)
      publish()
    },
    stop(chatId) {
      if (current?.chatId === chatId) stopCurrent()
    },
    cancelChat(chatId) {
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i].chatId === chatId) unqueue(i)
      if (current?.chatId === chatId) stopCurrent()
      else publish()
    },
    onEvent,
    state: () => snapshot
  }
}

// ---------- Reading the state ----------

/** Something is running or waiting: the window's jobs or another caller's. A send now joins the queue. */
export const isBusy = (s: QueueState): boolean => s.current !== null || s.queued.length > 0 || s.foreign.length > 0

/** Other callers' jobs that run before the window's next one: those using the models while the window's job waits, or while it has none. */
const foreignAhead = (s: QueueState): number => (!s.current || s.current.waiting ? s.foreign.length : 0)

/** How many jobs run before a job sent now. */
export const aheadOfNew = (s: QueueState): number => foreignAhead(s) + (s.current ? 1 : 0) + s.queued.length

/** How many jobs run before this queued one, or -1 when it is not in the queue. */
export function aheadOf(s: QueueState, msgId: string): number {
  const i = s.queued.findIndex((t) => t.msgId === msgId)
  return i < 0 ? -1 : foreignAhead(s) + (s.current ? 1 : 0) + i
}

/** running: the chat's job is using the models. queued: it only has jobs waiting (here, or in the pipeline). */
export function chatState(s: QueueState, chatId: string): 'running' | 'queued' | null {
  if (s.current?.chatId === chatId && !s.current.waiting) return 'running'
  if (s.current?.chatId === chatId || s.queued.some((t) => t.chatId === chatId)) return 'queued'
  return null
}

/** A chat loaded from disk: jobs in flight when it was saved cannot resume, so they read as stopped and can be run again. */
export const interrupted = (messages: readonly Message[]): Message[] =>
  messages.map((m) =>
    m.role === 'result' && (m.status === 'running' || m.status === 'queued') ? { ...m, status: 'cancelled', live: undefined, progress: undefined } : m
  )
