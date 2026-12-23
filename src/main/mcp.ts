// A local Streamable-HTTP MCP server exposing detect/deslop to the user's agents (Claude Code, Codex).
// Loopback only; the endpoint path carries a random secret; any browser Origin is refused (DNS rebinding / CSRF).
// Tools and JSON-RPC dispatch live in mcp-core.ts; this file is the HTTP transport.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import { dirname } from 'node:path'
import type { McpInfo } from '../shared/types.ts'
import { type McpCoreDeps, createDispatcher, rpcError } from './mcp-core.ts'

export interface McpDeps extends McpCoreDeps {
  /** Persisted secret + preferred port live here. */
  stateFile: string
  /** Listen on the saved port or not at all, instead of moving to a free one (which also replaces the secret).
   *  For a second process sharing the state file: the first one's registrations must keep working. */
  strictPort?: boolean
}

const PREFERRED_PORT = 47600
const PORT_TRIES = 20
const MAX_BODY = 2 * 1024 * 1024
/** An oversized body is still read (and dropped) up to this size before the 413 is sent: answering while the client
 *  is mid-upload resets its connection, and it then reports a broken pipe instead of the 413. Beyond it, we cut. */
const MAX_DISCARD = 8 * MAX_BODY
const MAX_TEXT = 200_000

/** HTTP status for a JSON-RPC error under the 2026-07-28 transport rules (older revisions always use 200). */
const modernStatus = (code: number): number => (code === -32601 ? 404 : [-32700, -32600, -32602, -32020, -32021, -32022].includes(code) ? 400 : 200)

/** Decodes the `=?base64?…?=` sentinel used for non-ASCII header values. */
const headerValue = (v: string | string[] | undefined): string | undefined => {
  const s = Array.isArray(v) ? v[0] : v
  const m = s && /^=\?base64\?(.*)\?=$/.exec(s)
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : s
}

// ---------- Server ----------

interface State {
  secret: string
  port: number
}

export function createMcp(deps: McpDeps): { start(): Promise<McpInfo>; stop(): Promise<void>; info(): McpInfo | null } {
  let server: Server | null = null
  let current: McpInfo | null = null
  let secret = Buffer.alloc(0)

  const { dispatch } = createDispatcher(deps, { maxText: MAX_TEXT })

  const send = (res: ServerResponse, status: number, body?: object, headers: Record<string, string> = {}): void => {
    if (res.writableEnded || res.destroyed) return
    if (body === undefined) {
      res.writeHead(status, headers).end()
      return
    }
    const json = JSON.stringify(body)
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(json)), ...headers }).end(json)
  }

  async function onRequest(req: IncomingMessage, res: ServerResponse, port: number): Promise<void> {
    const host = (req.headers.host ?? '').toLowerCase()
    if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, '127.0.0.1', 'localhost', '[::1]'].includes(host)) return send(res, 403, rpcError(-32600, 'Forbidden host'))
    // Agent CLIs never send Origin; browsers always do on cross-origin POSTs.
    if (req.headers.origin !== undefined) return send(res, 403, rpcError(-32600, 'Forbidden origin'))
    const path = Buffer.from((req.url ?? '').split('?')[0])
    const expected = Buffer.from(`/mcp/${secret.toString('hex')}`)
    if (secret.length !== 16 || path.length !== expected.length || !timingSafeEqual(path, expected)) return send(res, 404)
    if (req.method !== 'POST') return send(res, 405, undefined, { Allow: 'POST' })
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return send(res, 415, rpcError(-32700, 'Content-Type must be application/json'))
    const tooLarge = (): void => send(res, 413, rpcError(-32600, 'Request too large'), { Connection: 'close' })
    const declared = Number(req.headers['content-length'] ?? 0)
    if (declared > MAX_DISCARD) return tooLarge()

    const chunks: Buffer[] = []
    let size = 0
    let over = declared > MAX_BODY
    try {
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length
        if (size > MAX_DISCARD) return tooLarge()
        if (size > MAX_BODY) {
          over = true
          chunks.length = 0
        } else if (!over) chunks.push(chunk)
      }
    } catch {
      return
    }
    if (over) return tooLarge()
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return send(res, 400, rpcError(-32700, 'Parse error'))
    }

    const header = (name: string): string | undefined => headerValue(req.headers[name])
    const ac = new AbortController()
    res.on('close', () => {
      if (!res.writableFinished) ac.abort(new Error('Client disconnected'))
    })
    try {
      if (Array.isArray(parsed)) {
        // Batches exist only in 2025-03-26; served with the initialize-based rules.
        const out = []
        for (const m of parsed) {
          const r = await dispatch(m, { signal: ac.signal, modernAllowed: false, header })
          if (r) out.push(r.body)
        }
        return out.length ? send(res, 200, out) : send(res, 202)
      }
      const r = await dispatch(parsed, { signal: ac.signal, modernAllowed: true, header })
      return r ? send(res, r.modern && r.code !== undefined ? modernStatus(r.code) : 200, r.body) : send(res, 202)
    } catch {
      if (!ac.signal.aborted) send(res, 500, rpcError(-32603, 'Internal error'))
    }
  }

  async function loadState(): Promise<State> {
    try {
      const s = JSON.parse(await readFile(deps.stateFile, 'utf8')) as Partial<State>
      if (typeof s.secret === 'string' && /^[0-9a-f]{32}$/.test(s.secret) && Number.isInteger(s.port)) return s as State
    } catch {
      // First run or unreadable: start fresh.
    }
    return { secret: randomBytes(16).toString('hex'), port: PREFERRED_PORT }
  }

  const listen = (s: Server, port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const onError = (e: Error): void => reject(e)
      s.once('error', onError)
      s.listen(port, '127.0.0.1', () => {
        s.off('error', onError)
        const addr = s.address()
        resolve(typeof addr === 'object' && addr ? addr.port : port)
      })
    })

  async function doStart(): Promise<McpInfo> {
    if (current) return current
    const state = await loadState()
    let port = 0
    const s = createServer((req, res) => void onRequest(req, res, port))
    // The stored port first, so existing `claude mcp add` / `codex mcp add` registrations keep working.
    const candidates = deps.strictPort ? [state.port] : [...new Set([state.port, ...Array.from({ length: PORT_TRIES }, (_, i) => PREFERRED_PORT + i)]), 0]
    for (const p of candidates) {
      try {
        port = await listen(s, p)
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || p === 0) throw e
        if (deps.strictPort) throw new Error(`Port ${p} is in use, most likely by the Deslop app's own MCP server`)
      }
    }
    // Moved: old registrations now point at whoever holds the old port, so they must not carry a valid secret.
    const hex = port === state.port ? state.secret : randomBytes(16).toString('hex')
    try {
      await mkdir(dirname(deps.stateFile), { recursive: true })
      // A fresh temp file gets mode 0600 on creation; the rename replaces a state file with looser permissions.
      const tmp = `${deps.stateFile}.${process.pid}.tmp`
      await rm(tmp, { force: true })
      await writeFile(tmp, JSON.stringify({ secret: hex, port }), { mode: 0o600 })
      await rename(tmp, deps.stateFile)
    } catch (e) {
      s.close()
      throw e
    }
    secret = Buffer.from(hex, 'hex')
    server = s
    const url = `http://127.0.0.1:${port}/mcp/${hex}`
    current = {
      url,
      commands: [
        { label: 'Claude Code', command: `claude mcp add --transport http --scope user deslop ${url}` },
        { label: 'Codex', command: `codex mcp add deslop --url ${url}` },
        { label: 'JSON', command: JSON.stringify({ mcpServers: { deslop: { type: 'http', url } } }) }
      ]
    }
    return current
  }

  async function doStop(): Promise<void> {
    const s = server
    server = null
    current = null
    secret = Buffer.alloc(0)
    if (!s) return
    s.closeAllConnections()
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }

  // start() and stop() run one at a time, in call order.
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn)
    chain = run.catch(() => {})
    return run
  }

  return { start: () => serial(doStart), stop: () => serial(doStop), info: () => current }
}