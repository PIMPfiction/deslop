import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { zipSync } from 'fflate'
import { extract } from '../../src/main/models/archive.ts'

const posixOnly = { skip: process.platform === 'win32' && 'POSIX only' }

const root = await realpath(await mkdtemp(join(process.env.DESLOP_TEST_TMP ?? tmpdir(), 'deslop-archive-')))
after(() => rm(root, { recursive: true, force: true }))
let n = 0
const fresh = async (): Promise<string> => {
  const d = join(root, String(n++))
  await mkdir(d, { recursive: true })
  return d
}

/** A ustar entry; long names go in a pax header like modern tar does. */
function tarEntry(name: string, opts: { type?: string; mode?: number; data?: Buffer; link?: string } = {}): Buffer {
  const data = opts.data ?? Buffer.alloc(0)
  const blocks: Buffer[] = []
  if (name.length > 99) {
    const rec = (len: number): string => `${len} path=${name}\n`
    let len = rec(0).length
    while (rec(len).length !== len) len = rec(len).length
    blocks.push(tarEntry('PaxHeader', { type: 'x', data: Buffer.from(rec(len)) }))
    name = name.slice(-99)
  }
  const h = Buffer.alloc(512)
  h.write(name, 0)
  h.write(`${(opts.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100)
  h.write('0000000\0', 108)
  h.write('0000000\0', 116)
  h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124)
  h.write('00000000000\0', 136)
  h.write(opts.type ?? '0', 156)
  if (opts.link) h.write(opts.link, 157)
  h.write('ustar\x0000', 257)
  h.write('        ', 148)
  let sum = 0
  for (const b of h) sum += b
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([...blocks, h, data, pad])
}

const big = randomBytes(3 * 1024 * 1024 + 17)
const longDir = `llama-b1/${'deep/'.repeat(25)}`

test('tar.gz: files, modes, long names, symlinks, hardlinks', posixOnly, async () => {
  const tar = Buffer.concat([
    tarEntry('llama-b1/', { type: '5', mode: 0o755 }),
    tarEntry('llama-b1/llama-server', { mode: 0o755, data: Buffer.from('#!/bin/sh\necho hi\n') }),
    tarEntry('llama-b1/libggml.so.0.1', { data: big }),
    tarEntry('llama-b1/libggml.so.0', { type: '2', link: 'libggml.so.0.1' }),
    tarEntry('llama-b1/libggml.so', { type: '2', link: 'libggml.so.0' }),
    tarEntry('llama-b1/libggml-copy.so', { type: '1', link: 'llama-b1/libggml.so.0.1' }),
    tarEntry(`${longDir}file.txt`, { data: Buffer.from('long') }),
    tarEntry('llama-b1/escape', { type: '2', link: '../../outside' }),
    Buffer.alloc(1024)
  ])
  const file = join(await fresh(), 'a.tar.gz')
  await writeFile(file, gzipSync(tar))
  const dest = await fresh()
  await extract(file, dest)

  const server = join(dest, 'llama-b1/llama-server')
  assert.equal((await stat(server)).mode & 0o777, 0o755)
  assert.deepEqual(await readFile(join(dest, 'llama-b1/libggml.so.0.1')), big)
  assert.equal(await readlink(join(dest, 'llama-b1/libggml.so.0')), 'libggml.so.0.1')
  assert.deepEqual(await readFile(join(dest, 'llama-b1/libggml.so')), big)
  assert.deepEqual(await readFile(join(dest, 'llama-b1/libggml-copy.so')), big)
  assert.equal(await readFile(join(dest, `${longDir}file.txt`), 'utf8'), 'long')
  await assert.rejects(lstat(join(dest, 'llama-b1/escape')), 'symlink pointing outside is skipped')
})

test('tar.gz made by the system tar (GNU long names, symlinks)', { skip: !hasTar() }, async () => {
  const src = await fresh()
  const dir = join(src, 'build', 'bin')
  await mkdir(join(dir, 'x'.repeat(120)), { recursive: true })
  await writeFile(join(dir, 'llama-server'), '#!/bin/sh\n', { mode: 0o755 })
  await writeFile(join(dir, 'libllama.so.1'), big)
  await symlink('libllama.so.1', join(dir, 'libllama.so'))
  await writeFile(join(dir, 'x'.repeat(120), 'y'.repeat(120)), 'deep')
  const file = join(await fresh(), 'b.tar.gz')
  execFileSync('tar', ['--format=gnu', '-czf', file, '-C', src, 'build'])
  const dest = await fresh()
  await extract(file, dest)
  const out = join(dest, 'build', 'bin')
  assert.equal((await stat(join(out, 'llama-server'))).mode & 0o111, 0o111)
  assert.equal(await readlink(join(out, 'libllama.so')), 'libllama.so.1')
  assert.deepEqual(await readFile(join(out, 'libllama.so')), big)
  assert.equal(await readFile(join(out, 'x'.repeat(120), 'y'.repeat(120)), 'utf8'), 'deep')
})

test('tar.gz: truncated archive is an error', async () => {
  const gz = gzipSync(Buffer.concat([tarEntry('a.bin', { data: big }), Buffer.alloc(1024)]))
  const file = join(await fresh(), 'c.tar.gz')
  await writeFile(file, gz.subarray(0, gz.length >> 1))
  await assert.rejects(extract(file, await fresh()))
})

const unix = (mode: number) => ({ os: 3, attrs: (mode << 16) >>> 0 })

test('zip: deflated and stored entries, unix modes, symlinks, CRC check', async () => {
  const zip = zipSync({
    'bin/': [new Uint8Array(0), unix(0o040755)],
    'bin/llama-server': [Buffer.from('#!/bin/sh\n'), { ...unix(0o100755), level: 6 }],
    'bin/libggml.dylib': [big, { ...unix(0o100644), level: 0 }],
    'bin/libggml.0.dylib': [Buffer.from('libggml.dylib'), unix(0o120755)],
    'bin/ggml.dll': [Buffer.from('dll'), { level: 9 }],
    'empty.txt': [new Uint8Array(0), { level: 0 }]
  })
  const file = join(await fresh(), 'a.zip')
  await writeFile(file, zip)
  const dest = await fresh()
  await extract(file, dest)
  assert.equal((await stat(join(dest, 'bin/llama-server'))).mode & 0o777, 0o755)
  assert.deepEqual(await readFile(join(dest, 'bin/libggml.dylib')), big)
  assert.equal(await readlink(join(dest, 'bin/libggml.0.dylib')), 'libggml.dylib')
  assert.equal(await readFile(join(dest, 'bin/ggml.dll'), 'utf8'), 'dll')
  assert.equal((await stat(join(dest, 'empty.txt'))).size, 0)

  // Flip a byte inside the stored entry: the CRC must catch it.
  const bad = Buffer.from(zip)
  bad[bad.indexOf(big.subarray(0, 64)) + 1000] ^= 0xff
  const badFile = join(await fresh(), 'bad.zip')
  await writeFile(badFile, bad)
  await assert.rejects(extract(badFile, await fresh()), /Corrupt zip entry/)
})

test('zip: entries escaping the destination are refused', async () => {
  const file = join(await fresh(), 'evil.zip')
  await writeFile(file, zipSync({ '../evil.txt': Buffer.from('x') }))
  const dest = await fresh()
  await assert.rejects(extract(file, dest), /Unsafe path/)
})

test('zip: not a zip', async () => {
  const file = join(await fresh(), 'x.zip')
  await writeFile(file, 'hello')
  await assert.rejects(extract(file, await fresh()), /Not a zip|truncated/)
})

test('tar.gz: a chain of links cannot lead a later entry outside', async () => {
  const base = await fresh()
  const dest = join(base, 'out')
  const victim = join(base, 'victim')
  await mkdir(victim)
  const file = join(base, 'evil.tar.gz')
  await writeFile(
    file,
    gzipSync(
      Buffer.concat([
        tarEntry('x/y/z/', { type: '5', mode: 0o755 }),
        tarEntry('x/y/z/s', { type: '2', link: '../../..' }),
        tarEntry('x/y/z/s/t', { type: '2', link: '../../../victim' }),
        tarEntry('x/y/z/s/t/pwned.txt', { data: Buffer.from('pwned') }),
        tarEntry('a', { type: '2', link: '.' }),
        tarEntry('a/b', { type: '2', link: '..' }),
        Buffer.alloc(1024)
      ])
    )
  )
  await extract(file, dest).catch(() => {})
  assert.deepEqual(await readdir(victim), [])
  assert.deepEqual((await readdir(base)).sort(), ['evil.tar.gz', 'out', 'victim'])
  for (const link of ['a/b', 'x/y/z/s/t']) {
    const real = await realpath(join(dest, link)).catch(() => dest)
    assert.ok(real.startsWith(await realpath(dest)), link)
  }
})

test('zip: a chain of links cannot lead a later entry outside', async () => {
  const base = await fresh()
  const victim = join(base, 'victim')
  await mkdir(victim)
  const file = join(base, 'evil.zip')
  await writeFile(
    file,
    zipSync({
      l1: [Buffer.from('.'), unix(0o120755)],
      'l1/l2': [Buffer.from('../victim'), unix(0o120755)],
      'l1/l2/pwned.txt': [Buffer.from('pwned'), unix(0o100644)]
    })
  )
  await extract(file, join(base, 'out')).catch(() => {})
  assert.deepEqual(await readdir(victim), [])
})

test('writes never follow a link that already exists in the destination', async () => {
  const base = await fresh()
  const dest = join(base, 'out')
  const victim = join(base, 'victim')
  await mkdir(victim)
  await mkdir(dest)
  await symlink(victim, join(dest, 'lib'))
  await writeFile(join(victim, 'keep.so'), 'original')
  await symlink(join(victim, 'keep.so'), join(dest, 'file.so'))
  const file = join(base, 'a.tar.gz')
  await writeFile(
    file,
    gzipSync(
      Buffer.concat([
        tarEntry('file.so', { data: Buffer.from('new') }),
        tarEntry('lib/evil.so', { data: Buffer.from('x') }),
        Buffer.alloc(1024)
      ])
    )
  )
  await assert.rejects(extract(file, dest), /Unsafe path/)
  assert.equal(
    await readFile(join(victim, 'keep.so'), 'utf8'),
    'original',
    'the existing link was replaced, not written through'
  )
  assert.equal(await readFile(join(dest, 'file.so'), 'utf8'), 'new')
  assert.deepEqual(await readdir(victim), ['keep.so'])
})

function hasTar(): boolean {
  try {
    return execFileSync('tar', ['--version']).toString().includes('GNU')
  } catch {
    return false
  }
}
