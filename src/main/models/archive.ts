// Streaming extraction of .zip and .tar.gz into a folder. Nothing is held in memory beyond small headers.
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, link, lstat, mkdir, open, realpath, rm, symlink } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { PassThrough, Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createGunzip, createInflateRaw } from 'node:zlib'

export function extract(file: string, dest: string, signal?: AbortSignal): Promise<void> {
  return /\.zip$/i.test(file) ? extractZip(file, dest, signal) : extractTarGz(file, dest, signal)
}

const unsafe = (name: string): Error => new Error(`Unsafe path in archive: ${name}`)

/**
 * Writes entries under one real root. Every write is checked against real paths, not only lexically, and
 * symlinks are made after all other entries, so no chain of links (or a link already on disk) can lead a
 * write outside the root.
 */
class Tree {
  private readonly root: string
  private readonly links: [string, string][] = []

  private constructor(root: string) {
    this.root = root
  }

  static async open(dest: string): Promise<Tree> {
    await mkdir(dest, { recursive: true })
    return new Tree(await realpath(dest))
  }

  private inside(p: string): boolean {
    return p === this.root || p.startsWith(this.root + sep)
  }

  private path(name: string): string {
    const out = resolve(this.root, name.replace(/\\/g, '/'))
    if (!this.inside(out)) throw unsafe(name)
    return out
  }

  /** Creates dir, first checking that its nearest existing ancestor really is inside the root. */
  private async ensureDir(dir: string, name: string): Promise<void> {
    for (let probe = dir; ; probe = dirname(probe)) {
      const real = await realpath(probe).catch(() => null)
      if (real === null) continue
      if (!this.inside(real)) throw unsafe(name)
      break
    }
    await mkdir(dir, { recursive: true })
    if (!this.inside(await realpath(dir))) throw unsafe(name)
  }

  /** A fresh path for a new entry: parent created and checked, anything already there removed. */
  private async place(name: string): Promise<string> {
    const out = this.path(name)
    if (out === this.root) throw unsafe(name)
    await this.ensureDir(dirname(out), name)
    await rm(out, { force: true })
    return out
  }

  async dir(name: string): Promise<void> {
    await this.ensureDir(this.path(name), name)
  }

  async file(name: string, mode: number, ...stages: [Readable, ...Transform[]]): Promise<void> {
    const out = await this.place(name)
    await pipeline([...stages, createWriteStream(out)])
    if (mode & 0o777) await chmod(out, mode & 0o777)
  }

  async hardlink(name: string, target: string): Promise<void> {
    const from = await realpath(this.path(target))
    if (!this.inside(from)) throw unsafe(target)
    const out = await this.place(name)
    await link(from, out).catch(() => copyFile(from, out))
  }

  symlink(name: string, target: string): void {
    this.links.push([name, target])
  }

  async finish(): Promise<void> {
    const made: string[] = []
    const copies: [string, string][] = []
    for (const [name, target] of this.links) {
      // A real directory from another entry wins over a link of the same name.
      if ((await lstat(this.path(name)).catch(() => null))?.isDirectory()) continue
      const out = await this.place(name)
      const resolved = resolve(await realpath(dirname(out)), target)
      if (!this.inside(resolved)) continue
      // Creating symlinks needs privileges on Windows; copy the target instead.
      await symlink(target, out).then(
        () => made.push(out),
        () => copies.push([resolved, out])
      )
    }
    // A chain of links can still end outside (or nowhere); drop those.
    for (const out of made) {
      const real = await realpath(out).catch(() => null)
      if (real === null || !this.inside(real)) await rm(out, { force: true })
    }
    for (const [from, to] of copies) {
      const real = await realpath(from).catch(() => null)
      if (real && this.inside(real)) await copyFile(real, to).catch(() => {})
    }
  }
}

// ---------- zip ----------

async function extractZip(file: string, dest: string, signal?: AbortSignal): Promise<void> {
  const fh = await open(file, 'r')
  const read = async (length: number, position: number): Promise<Buffer> => {
    const buf = Buffer.alloc(length)
    const { bytesRead } = await fh.read(buf, 0, length, position)
    if (bytesRead !== length) throw new Error('Archive is truncated')
    return buf
  }
  const tree = await Tree.open(dest)
  try {
    const { size } = await fh.stat()
    const tailLength = Math.min(size, 22 + 0xffff)
    const tail = await read(tailLength, size - tailLength)
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    if (eocd < 0) throw new Error('Not a zip archive')
    const count = tail.readUInt16LE(eocd + 10)
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOffset = tail.readUInt32LE(eocd + 16)
    if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported')
    const cd = await read(cdSize, cdOffset)

    for (let i = 0, p = 0; i < count; i++) {
      signal?.throwIfAborted()
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt zip archive')
      const madeBy = cd.readUInt16LE(p + 4) >> 8
      const flags = cd.readUInt16LE(p + 8)
      const method = cd.readUInt16LE(p + 10)
      const crc = cd.readUInt32LE(p + 16)
      const compressed = cd.readUInt32LE(p + 20)
      const nameLength = cd.readUInt16LE(p + 28)
      const offset = cd.readUInt32LE(p + 42)
      const mode = madeBy === 3 ? cd.readUInt32LE(p + 38) >>> 16 : 0 // 3 = unix
      const name = cd.toString('utf8', p + 46, p + 46 + nameLength)
      p += 46 + nameLength + cd.readUInt16LE(p + 30) + cd.readUInt16LE(p + 32)

      if (name.endsWith('/') || (mode & 0o170000) === 0o040000) {
        await tree.dir(name)
        continue
      }
      if (flags & 1) throw new Error('Encrypted zip archives are not supported')
      if (method !== 0 && method !== 8) throw new Error(`Unsupported zip compression method ${method}`)
      const local = await read(30, offset)
      if (local.readUInt32LE(0) !== 0x04034b50) throw new Error('Corrupt zip archive')
      const start = offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28)

      let sum = 0
      const check = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          sum = crc32(chunk, sum)
          cb(null, chunk)
        },
        flush(cb) {
          cb(sum >>> 0 === crc ? null : new Error(`Corrupt zip entry: ${name}`))
        }
      })
      const source = (): Readable =>
        compressed ? createReadStream(file, { start, end: start + compressed - 1, signal }) : Readable.from([])
      const decode = method === 8 ? createInflateRaw() : new PassThrough()

      if ((mode & 0o170000) === 0o120000) {
        const chunks: Buffer[] = []
        await pipeline(source(), decode, check, async (it: AsyncIterable<Buffer>) => {
          for await (const c of it) chunks.push(c)
        })
        tree.symlink(name, Buffer.concat(chunks).toString('utf8'))
        continue
      }
      await tree.file(name, mode, source(), decode, check)
    }
    await tree.finish()
  } finally {
    await fh.close()
  }
}

// ---------- tar.gz ----------

/** Pulls exact byte counts out of a chunked stream. */
class Bytes {
  private buf: Buffer = Buffer.alloc(0)
  private readonly it: AsyncIterator<Buffer>
  constructor(source: AsyncIterable<Buffer>) {
    this.it = source[Symbol.asyncIterator]()
  }

  /** false at a clean end of input. */
  private async fill(n: number): Promise<boolean> {
    while (this.buf.length < n) {
      const r = await this.it.next()
      if (r.done) return false
      this.buf = this.buf.length ? Buffer.concat([this.buf, r.value]) : r.value
    }
    return true
  }

  async take(n: number): Promise<Buffer | null> {
    if (!(await this.fill(n))) {
      if (this.buf.length) throw new Error('Archive is truncated')
      return null
    }
    const out = this.buf.subarray(0, n)
    this.buf = this.buf.subarray(n)
    return out
  }

  async *chunks(n: number): AsyncGenerator<Buffer> {
    while (n > 0) {
      if (!this.buf.length && !(await this.fill(1))) throw new Error('Archive is truncated')
      const c = this.buf.subarray(0, Math.min(n, this.buf.length))
      this.buf = this.buf.subarray(c.length)
      n -= c.length
      yield c
    }
  }

  async skip(n: number): Promise<void> {
    for await (const _ of this.chunks(n));
  }

  /** Reads to the end so the source is closed and the gzip trailer (and its CRC) is checked. */
  async drain(): Promise<void> {
    while (!(await this.it.next()).done);
  }
}

const cstr = (b: Buffer, start = 0, length = b.length): string => {
  const s = b.subarray(start, start + length)
  const end = s.indexOf(0)
  return s.toString('utf8', 0, end < 0 ? s.length : end)
}
const octal = (b: Buffer, start: number, length: number): number => parseInt(cstr(b, start, length).trim() || '0', 8)

function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  for (let p = 0; p < data.length; ) {
    const space = data.indexOf(0x20, p)
    const length = parseInt(data.toString('utf8', p, space), 10)
    if (!(length > 0)) break
    const record = data.toString('utf8', space + 1, p + length - 1)
    const eq = record.indexOf('=')
    out[record.slice(0, eq)] = record.slice(eq + 1)
    p += length
  }
  return out
}

async function extractTarGz(file: string, dest: string, signal?: AbortSignal): Promise<void> {
  const src = createReadStream(file, { signal })
  const gunzip = createGunzip()
  src.on('error', (e) => gunzip.destroy(e))
  const tree = await Tree.open(dest)
  try {
    await readTar(new Bytes(src.pipe(gunzip)), tree, signal)
  } finally {
    src.destroy()
    gunzip.destroy()
  }
  await tree.finish()
}

async function readTar(r: Bytes, tree: Tree, signal?: AbortSignal): Promise<void> {
  let pax: Record<string, string> = {}
  let longName: string | null = null
  let longLink: string | null = null

  for (;;) {
    signal?.throwIfAborted()
    const h = await r.take(512)
    if (!h || h.every((b) => b === 0)) break
    const size = octal(h, 124, 12)
    const padded = Math.ceil(size / 512) * 512
    const type = h[156] ? String.fromCharCode(h[156]) : '0'

    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      const data = (await r.take(padded))?.subarray(0, size)
      if (!data) throw new Error('Archive is truncated')
      if (type === 'x') pax = parsePax(data)
      else if (type === 'L') longName = cstr(data)
      else if (type === 'K') longLink = cstr(data)
      continue
    }

    const prefix = cstr(h, 257, 6) === 'ustar' ? cstr(h, 345, 155) : ''
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/` : '') + cstr(h, 0, 100)
    const linkName = pax.linkpath ?? longLink ?? cstr(h, 157, 100)
    const mode = octal(h, 100, 8) & 0o777
    pax = {}
    longName = longLink = null

    if (type === '0' || type === '7') {
      await tree.file(name, mode, Readable.from(r.chunks(size)))
      await r.skip(padded - size)
      continue
    }
    await r.skip(padded)
    if (type === '5') await tree.dir(name)
    else if (type === '2') tree.symlink(name, linkName)
    else if (type === '1') await tree.hardlink(name, linkName)
  }
  await r.drain()
}
