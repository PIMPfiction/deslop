// Resumable single-file download: <dest>.part + Range, retries with backoff, sha256 check, atomic rename.
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

export type Fetch = typeof fetch

export interface FileSpec {
  url: string
  dest: string
  /** Expected size; null when unknown (then taken from the response headers). */
  size: number | null
  sha256: string | null
}

export interface DownloadOptions {
  signal: AbortSignal
  /** Bytes of this file on disk so far (absolute, not a delta). */
  onProgress?: (bytes: number) => void
  onVerify?: () => void
  fetch?: Fetch
  retries?: number
  backoffMs?: number
}

export class HttpError extends Error {
  readonly status: number
  constructor(status: number) {
    super(status === 404 ? 'File not found on the server' : `Server responded ${status}`)
    this.status = status
  }
}

class Retry extends Error {}

const transient = (e: unknown): boolean =>
  e instanceof HttpError
    ? e.status >= 500 || e.status === 408 || e.status === 429
    : e instanceof Retry ||
      e instanceof TypeError || // undici network failures and dropped bodies
      /^(ECONN|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR)/.test(String((e as NodeJS.ErrnoException)?.code ?? ''))

export const fileSize = async (path: string): Promise<number> => (await stat(path).catch(() => null))?.size ?? 0

export async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal, highWaterMark: 1 << 20 })) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(done, ms)
    function done(): void {
      signal.removeEventListener('abort', done)
      clearTimeout(t)
      if (signal.aborted) reject(signal.reason)
      else resolve()
    }
    signal.addEventListener('abort', done)
  })

/** Retries an fs operation that antivirus or indexers can briefly block on Windows (~12 s at most). */
export async function patiently<T>(op: () => Promise<T>): Promise<T> {
  for (let wait = 100; ; wait *= 2) {
    try {
      return await op()
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? ''
      if (process.platform !== 'win32' || wait > 6400 || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw e
      await new Promise((r) => setTimeout(r, wait))
    }
  }
}

/** Hugging Face announces an LFS file's sha256 as X-Linked-ETag on its redirect to the CDN. */
async function linkedSha256(url: string, fetchFn: Fetch, signal: AbortSignal): Promise<string | null> {
  const res = await fetchFn(url, { method: 'HEAD', redirect: 'manual', signal }).catch(() => null)
  const tag = res?.headers.get('x-linked-etag')?.replace(/"/g, '').toLowerCase()
  return tag && /^[0-9a-f]{64}$/.test(tag) ? tag : null
}

const strongEtag = (res: Response): string | null => {
  const tag = res.headers.get('etag')
  return tag && !tag.startsWith('W/') ? tag : null
}

/**
 * Downloads spec.url to spec.dest. Never leaves a partial file at dest; resumes from dest.part, sending the
 * ETag kept in dest.part.etag as If-Range so a file changed on the server restarts instead of being spliced.
 */
export async function downloadFile(spec: FileSpec, opts: DownloadOptions): Promise<void> {
  const { signal, onProgress, onVerify, retries = 6, backoffMs = 1000 } = opts
  const fetchFn = opts.fetch ?? fetch
  const part = `${spec.dest}.part`
  const tagFile = `${part}.etag`
  const discard = async (): Promise<void> => {
    await rm(part, { force: true })
    await rm(tagFile, { force: true })
  }
  const sha256 = spec.sha256?.toLowerCase() ?? (await linkedSha256(spec.url, fetchFn, signal))
  let size = spec.size
  let failures = 0

  for (;;) {
    signal.throwIfAborted()
    let have = await fileSize(part)
    if (size !== null && have > size) {
      await discard()
      have = 0
    }
    onProgress?.(have)
    if (size !== null && have === size) break

    const startedAt = have
    try {
      const saved = have ? await readFile(tagFile, 'utf8').catch(() => null) : null
      const headers: Record<string, string> = have ? { range: `bytes=${have}-` } : {}
      if (saved) headers['if-range'] = saved
      const res = await fetchFn(spec.url, { signal, headers })
      if (res.status === 416) {
        await res.body?.cancel()
        const total = Number(/\/(\d+)$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? NaN)
        if (total === have) {
          size = have
          break
        }
        await discard()
        throw new Retry('Range not satisfiable')
      }
      if (!res.ok) {
        await res.body?.cancel()
        throw new HttpError(res.status)
      }
      if (!res.body) throw new Retry('Empty response')
      const etag = strongEtag(res)
      if (res.status === 206) {
        const range = /bytes (\d+)-\d+\/(\d+|\*)/.exec(res.headers.get('content-range') ?? '')
        if (!range || Number(range[1]) !== have || (saved && etag && etag !== saved)) {
          await res.body.cancel()
          await discard()
          throw new Retry('Server sent the wrong range')
        }
        if (size === null && range[2] !== '*') size = Number(range[2])
      } else {
        // 200: the server ignored Range, the file changed (If-Range), or there was nothing to resume.
        have = 0
        onProgress?.(0)
        const length = res.headers.get('content-length')
        if (size === null && length !== null) size = Number(length)
      }
      if (!have) {
        if (etag) await writeFile(tagFile, etag)
        else await rm(tagFile, { force: true })
      }
      let written = have
      const count = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          written += chunk.length
          onProgress?.(written)
          cb(null, chunk)
        }
      })
      await pipeline(
        Readable.fromWeb(res.body as NodeReadableStream<Uint8Array>),
        count,
        createWriteStream(part, { flags: have ? 'a' : 'w' }),
        { signal }
      )
      const now = await fileSize(part)
      if (size === null) size = now
      if (now < size) throw new Retry('Connection closed early')
      if (now > size) {
        await discard()
        throw new Retry('Received more data than expected')
      }
      break
    } catch (e) {
      if (signal.aborted) throw signal.reason
      if (!transient(e)) throw e
      if ((await fileSize(part)) > startedAt) failures = 0
      if (++failures > retries) throw e instanceof Retry ? new Error(`Download failed: ${e.message}`) : e
      await sleep(Math.min(30_000, backoffMs * 2 ** (failures - 1)), signal)
    }
  }

  if (sha256) {
    onVerify?.()
    if ((await sha256File(part, signal)) !== sha256) {
      await discard()
      throw new Error('Checksum mismatch, the download was corrupted')
    }
  }
  await patiently(() => rename(part, spec.dest))
  await rm(tagFile, { force: true })
}
