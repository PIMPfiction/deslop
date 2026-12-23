// What MCP clients are doing with this app, for the window's activity view. In memory only. A call's text, arguments and
// error message never get here: the dispatcher passes the tool name and an outcome, and of a job event only the stage is kept.
import type { JobEvent, McpActivity, McpCall } from '../shared/types.ts'
import type { CallObserver } from './mcp-core.ts'

/** Calls remembered. Ones still waiting or running are never dropped. */
export const MAX_CALLS = 8

export interface McpActivityLog {
  get(): McpActivity
  /** A tool call has arrived. */
  begin(tool: McpCall['tool']): CallObserver
  setOtherProcess(state: McpActivity['otherProcess']): void
}

export function createMcpActivity(o: { onChange?: (a: McpActivity) => void; now?: () => number } = {}): McpActivityLog {
  const now = o.now ?? Date.now
  let calls: McpCall[] = []
  let otherProcess: McpActivity['otherProcess'] = null
  let ids = 0

  const get = (): McpActivity => ({ calls, otherProcess })
  const publish = (): void => o.onChange?.(get())
  const trim = (): void => {
    while (calls.length > MAX_CALLS) {
      const oldest = calls.findLastIndex((c) => c.endedAt !== undefined)
      if (oldest < 0) return
      calls = calls.toSpliced(oldest, 1)
    }
  }

  return {
    get,
    begin(tool) {
      const id = ++ids
      const patch = (fn: (c: McpCall) => McpCall): void => {
        const i = calls.findIndex((c) => c.id === id)
        // Ended calls are final; a late event changes nothing.
        if (i < 0 || calls[i].endedAt !== undefined) return
        calls = calls.with(i, fn(calls[i]))
        trim()
        publish()
      }
      const end = (state: 'done' | 'failed' | 'cancelled', outcome?: McpCall['outcome']): void =>
        patch((c) => ({ id, tool, state, at: c.at, endedAt: now(), ...(outcome ? { outcome } : {}) }))

      calls = [{ id, tool, state: 'waiting', at: now() }, ...calls]
      trim()
      publish()
      return {
        event(e: JobEvent) {
          if (e.type === 'started') patch((c) => ({ ...c, state: 'running' }))
          else if (e.type === 'stage') {
            const { stage, round, done, total } = e
            patch((c) => ({ id, tool, state: 'running', at: c.at, stage, round, done, total }))
          }
        },
        done: (outcome) => end('done', outcome),
        failed: () => end('failed'),
        cancelled: () => end('cancelled')
      }
    },
    setOtherProcess(state) {
      if (state === otherProcess) return
      otherProcess = state
      publish()
    }
  }
}
