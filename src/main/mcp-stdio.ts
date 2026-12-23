// MCP over stdio: one JSON-RPC message per line on stdin, answers and progress notifications on stdout.
// Nothing but protocol messages may reach stdout; diagnostics belong on stderr.
import type { Readable, Writable } from 'node:stream'
import { type Dispatcher, rpcError } from './mcp-core.ts'

/** Same limit as an HTTP request body. */
const MAX_LINE = 2 * 1024 * 1024
const NEWLINE = 0x0a

export interface StdioOptions {
  dispatcher: Dispatcher
  input: Readable
  output: Writable
  maxLine?: number
}

export interface StdioServer {
  /** Resolves when the client has closed its end (or the output broke) and every running call has been aborted. */
  closed: Promise<void>
  close(): void
}

export function serveStdio(o: StdioOptions): StdioServer {
  const maxLine = o.maxLine ?? MAX_LINE
  /** Running requests by id, for `notifications/cancelled`. */
  const running = new Map<string | number, AbortController>()
  const all = new Set<AbortController>()
  let open = true
  let done!: () => void
  const closed = new Promise<void>((r) => (done = r))

  const write = (message: object): void => {
    // JSON.stringify never emits a raw newline, so one message is always one line.
    if (open) o.output.write(`${JSON.stringify(message)}\n`)
  }

  async function serve(parsed: unknown): Promise<void> {
    const batch = Array.isArray(parsed)
    const msg = (!batch && typeof parsed === 'object' && parsed !== null ? parsed : {}) as { id?: unknown; method?: unknown; params?: { requestId?: unknown } }
    if (msg.method === 'notifications/cancelled') {
      const id = msg.params?.requestId
      if (typeof id === 'string' || typeof id === 'number') running.get(id)?.abort(new Error('Cancelled by the client'))
      return
    }
    const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : null
    const ac = new AbortController()
    all.add(ac)
    // A second request reusing a running id is a client error; the first keeps the cancellation slot.
    const tracked = id !== null && typeof msg.method === 'string' && !running.has(id)
    if (tracked) running.set(id, ac)
    const ctx = { signal: ac.signal, notify: write }
    try {
      if (batch) {
        // Batches exist only in 2025-03-26; served with the initialize-based rules.
        const out = []
        for (const m of parsed) {
          const r = await o.dispatcher.dispatch(m, { ...ctx, modernAllowed: false })
          if (r) out.push(r.body)
        }
        if (out.length) write(out)
        return
      }
      const r = await o.dispatcher.dispatch(parsed, { ...ctx, modernAllowed: true })
      if (r) write(r.body)
    } catch {
      // A cancelled request gets no answer.
      if (!ac.signal.aborted) write(rpcError(-32603, 'Internal error', id))
    } finally {
      all.delete(ac)
      if (tracked) running.delete(id)
    }
  }

  function line(buf: Buffer): void {
    const text = buf.toString('utf8').trim()
    if (!text) return
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return write(rpcError(-32700, 'Parse error'))
    }
    // Not awaited: a ping or a cancellation must get through while a long tool call runs.
    void serve(parsed)
  }

  let pending: Buffer[] = []
  let size = 0
  /** Inside a line that is already too long: drop bytes until its newline. */
  let skipping = false

  const onData = (chunk: Buffer): void => {
    let start = 0
    for (;;) {
      const nl = chunk.indexOf(NEWLINE, start)
      const part = chunk.subarray(start, nl < 0 ? chunk.length : nl)
      if (!skipping) {
        size += part.length
        if (size > maxLine) {
          skipping = true
          pending = []
          write(rpcError(-32600, 'Request too large'))
        } else if (part.length) pending.push(part)
      }
      if (nl < 0) return
      if (!skipping) line(pending.length === 1 ? pending[0] : Buffer.concat(pending))
      pending = []
      size = 0
      skipping = false
      start = nl + 1
    }
  }

  const close = (): void => {
    if (!open) return
    open = false
    o.input.off('data', onData)
    all.forEach((ac) => ac.abort(new Error('Client disconnected')))
    done()
  }

  o.input.on('data', onData)
  o.input.once('end', close)
  o.input.once('close', close)
  o.input.once('error', close)
  // EPIPE: the client went away without closing our stdin first.
  o.output.on('error', close)

  return { closed, close }
}
