// The messages of a chat, as the renderer stores them in Chat.messages. Types only, so any module can import them.
import type { Analysis, DeslopOptions, DeslopResult, FileKind, JobInput, JobStage, Usage, WriterId } from '@shared/types'
import type { Mode } from './store'

interface FileRef {
  name: string
  kind: FileKind
  words: number
  pages?: number
}

export interface UserMessage {
  id: string
  role: 'user'
  at: number
  text: string
  files: FileRef[]
}

/**
 * queued: waiting in the window's queue, or handed to the pipeline and waiting there behind another caller's job.
 * running: the pipeline has started it (its `started` event). A result saved as queued or running reads as cancelled
 * when its chat is loaded again: nothing resumes after a reload or a quit.
 */
export type JobStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled'

export interface Progress {
  stage: JobStage
  round?: number
  done?: number
  total?: number
}

export interface ResultMessage {
  id: string
  role: 'result'
  at: number
  mode: Mode
  /** File name, or null for typed text. */
  source: string | null
  /** Write: `text` is the user's request, not a text to score. */
  input: JobInput
  /** Deslop: how it was rewritten. Write: for the Deslop that follows the draft (absent in older chats). */
  options?: DeslopOptions
  /** Write: the agent CLI asked, and its text (so far while running, complete when done). */
  writer?: WriterId
  draft?: string
  status: JobStatus
  progress?: Progress
  /** Detect: the result. Deslop: only while running (the working copy); a finished deslop keeps just `result`. */
  analysis?: Analysis
  live?: { segmentId: number; text: string }
  result?: DeslopResult
  usage?: Usage[]
  error?: string
}

export type Message = UserMessage | ResultMessage
