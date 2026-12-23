// A tiny file server for tests: Range support, redirects, and scripted failures per request.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface ServedFile {
  body: Buffer
  ignoreRange?: boolean
  /** Per request index: send this many bytes, then cut the connection. */
  dropAfter?: (number | undefined)[]
  /** Per request index: answer with this status and no body. */
  status?: (number | undefined)[]
  /** Stream in 64 KiB chunks with this pause between them. */
  chunkDelayMs?: number
  /** Strong ETag; a Range request with a different If-Range gets the whole file (200). */
  etag?: string
}

type Route =
  | ServedFile
  | { redirect: string; headers?: Record<string, string> }
  | { json: unknown }
  | ((req: IncomingMessage, res: ServerResponse) => void)

export interface TestServer {
  url: string
  /** GET requests only. */
  log: { path: string; range: string | null; ifRange: string | null }[]
  routes: Map<string, Route>
  close(): Promise<void>
}

export async function serve(routes: Record<string, Route> = {}): Promise<TestServer> {
  const table = new Map(Object.entries(routes))
  const seen = new Map<string, number>()
  const log: TestServer['log'] = []
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url ?? '/')
    const ifRange = (req.headers['if-range'] as string | undefined) ?? null
    if (req.method !== 'HEAD') log.push({ path, range: req.headers.range ?? null, ifRange })
    const route = table.get(path) ?? table.get(path.split('?')[0])
    if (!route) return void res.writeHead(404).end()
    if (typeof route === 'function') return route(req, res)
    if ('redirect' in route) return void res.writeHead(302, { location: route.redirect, ...route.headers }).end()
    if ('json' in route)
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(route.json))
    const tag = route.etag ? { etag: route.etag } : {}
    if (req.method === 'HEAD') return void res.writeHead(200, { 'content-length': route.body.length, ...tag }).end()

    const i = seen.get(path) ?? 0
    seen.set(path, i + 1)
    const status = route.status?.[i]
    if (status) return void res.writeHead(status).end()
    const { body } = route
    let start = 0
    const m = /bytes=(\d+)-/.exec(req.headers.range ?? '')
    if (m && !route.ignoreRange && (!ifRange || ifRange === route.etag)) {
      start = Number(m[1])
      if (start >= body.length) return void res.writeHead(416, { 'content-range': `bytes */${body.length}` }).end()
      res.writeHead(206, {
        'content-length': body.length - start,
        'content-range': `bytes ${start}-${body.length - 1}/${body.length}`,
        ...tag
      })
    } else res.writeHead(200, { 'content-length': body.length, ...tag })

    const rest = body.subarray(start)
    const drop = route.dropAfter?.[i]
    if (drop !== undefined) {
      res.flushHeaders()
      res.write(rest.subarray(0, drop), () => setTimeout(() => res.socket?.destroy(), 20))
      return
    }
    if (!route.chunkDelayMs) return void res.end(rest)
    let p = 0
    const pump = (): void => {
      if (res.destroyed) return
      if (p >= rest.length) return void res.end()
      res.write(rest.subarray(p, (p += 65536)))
      setTimeout(pump, route.chunkDelayMs)
    }
    pump()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    log,
    routes: table,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections()
        server.close(() => r())
      })
  }
}
