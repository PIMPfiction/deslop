import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { downloadFile, HttpError } from '../../src/main/models/download.ts'
import { serve } from './server.ts'

const root = await mkdtemp(join(process.env.DESLOP_TEST_TMP ?? tmpdir(), 'deslop-dl-'))
after(() => rm(root, { recursive: true, force: true }))

const body = randomBytes(2 * 1024 * 1024 + 123)
const sha = createHash('sha256').update(body).digest('hex')
let n = 0
const dest = (): string => join(root, `f${n++}.bin`)
const opts = { signal: new AbortController().signal, backoffMs: 5 }
const exists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false
  )

test('downloads, verifies and renames; follows redirects', async () => {
  const s = await serve({ '/f': { body }, '/r': { redirect: '/f' } })
  const d = dest()
  const seen: number[] = []
  let verified = false
  await downloadFile(
    { url: `${s.url}/r`, dest: d, size: body.length, sha256: sha },
    { ...opts, onProgress: (b) => seen.push(b), onVerify: () => (verified = true) }
  )
  assert.deepEqual(await readFile(d), body)
  assert.equal(await exists(`${d}.part`), false)
  assert.ok(verified)
  assert.equal(seen.at(-1), body.length)
  await s.close()
})

test('resumes with Range after the connection drops mid-stream', async () => {
  const s = await serve({ '/f': { body, dropAfter: [300_000, 700_000] } })
  const d = dest()
  await downloadFile({ url: `${s.url}/f`, dest: d, size: body.length, sha256: sha }, opts)
  assert.deepEqual(await readFile(d), body)
  const ranges = s.log.map((l) => l.range)
  assert.equal(ranges.length, 3)
  assert.equal(ranges[0], null)
  assert.match(ranges[1]!, /^bytes=\d+-$/)
  assert.ok(Number(/=(\d+)/.exec(ranges[2]!)![1]) > Number(/=(\d+)/.exec(ranges[1]!)![1]))
  await s.close()
})

test('restarts from zero when the server ignores Range (200 instead of 206)', async () => {
  const s = await serve({ '/f': { body, ignoreRange: true } })
  const d = dest()
  await writeFile(
    `${d}.part`,
    body.subarray(0, 1000).map((b) => b ^ 1)
  )
  await downloadFile({ url: `${s.url}/f`, dest: d, size: body.length, sha256: sha }, opts)
  assert.deepEqual(await readFile(d), body)
  assert.equal(s.log[0].range, 'bytes=1000-')
  await s.close()
})

test('a .part that is already whole is finished via 416 when the size is unknown', async () => {
  const s = await serve({ '/f': { body } })
  const d = dest()
  await writeFile(`${d}.part`, body)
  await downloadFile({ url: `${s.url}/f`, dest: d, size: null, sha256: sha }, opts)
  assert.deepEqual(await readFile(d), body)
  await s.close()
})

test('checksum mismatch deletes the partial file and fails', async () => {
  const s = await serve({ '/f': { body } })
  const d = dest()
  await assert.rejects(
    downloadFile({ url: `${s.url}/f`, dest: d, size: body.length, sha256: '0'.repeat(64) }, opts),
    /Checksum mismatch/
  )
  assert.equal(await exists(d), false)
  assert.equal(await exists(`${d}.part`), false)
  await s.close()
})

test('404 fails at once, 503 is retried', async () => {
  const s = await serve({ '/ok': { body, status: [503, 503] } })
  const d = dest()
  await assert.rejects(downloadFile({ url: `${s.url}/missing`, dest: d, size: 10, sha256: null }, opts), (e) => {
    return e instanceof HttpError && e.status === 404
  })
  assert.equal(s.log.length, 1)
  await downloadFile({ url: `${s.url}/ok`, dest: d, size: body.length, sha256: sha }, opts)
  assert.deepEqual(await readFile(d), body)
  await s.close()
})

test('gives up after repeated failures without progress', async () => {
  const s = await serve({ '/f': { body, status: Array(10).fill(500) } })
  await assert.rejects(
    downloadFile({ url: `${s.url}/f`, dest: dest(), size: body.length, sha256: null }, { ...opts, retries: 2 })
  )
  assert.equal(s.log.length, 3)
  await s.close()
})

test('abort keeps the .part; a later call resumes from it', async () => {
  const s = await serve({ '/f': { body, chunkDelayMs: 5 } })
  const d = dest()
  const ctrl = new AbortController()
  const spec = { url: `${s.url}/f`, dest: d, size: body.length, sha256: sha }
  await assert.rejects(
    downloadFile(spec, {
      signal: ctrl.signal,
      onProgress: (b) => {
        if (b > 500_000) ctrl.abort()
      }
    })
  )
  const partial = (await stat(`${d}.part`)).size
  assert.ok(partial > 0 && partial < body.length, `partial ${partial}`)
  assert.deepEqual(await readFile(`${d}.part`), body.subarray(0, partial))

  await downloadFile(spec, opts)
  assert.deepEqual(await readFile(d), body)
  assert.equal(s.log.at(-1)!.range, `bytes=${partial}-`)
  await s.close()
})

test('without a known sha256, the X-Linked-ETag of the redirect is verified', async () => {
  const s = await serve({ '/f': { body }, '/ok': { redirect: '/f', headers: { 'x-linked-etag': `"${sha}"` } } })
  s.routes.set('/bad', { redirect: '/f', headers: { 'x-linked-etag': `"${'1'.repeat(64)}"` } })
  let verified = false
  const d = dest()
  await downloadFile(
    { url: `${s.url}/ok`, dest: d, size: null, sha256: null },
    { ...opts, onVerify: () => (verified = true) }
  )
  assert.ok(verified)
  assert.deepEqual(await readFile(d), body)
  await assert.rejects(
    downloadFile({ url: `${s.url}/bad`, dest: dest(), size: null, sha256: null }, opts),
    /Checksum mismatch/
  )
  await s.close()
})

test('a file replaced on the server between sessions restarts instead of being spliced (If-Range)', async () => {
  const s = await serve({ '/f': { body, etag: '"v1"', chunkDelayMs: 5 } })
  const d = dest()
  const ctrl = new AbortController()
  const spec = { url: `${s.url}/f`, dest: d, size: null, sha256: null }
  await assert.rejects(downloadFile(spec, { signal: ctrl.signal, onProgress: (b) => b > 300_000 && ctrl.abort() }))
  assert.equal(await readFile(`${d}.part.etag`, 'utf8'), '"v1"')

  const next = Buffer.from(body).reverse()
  s.routes.set('/f', { body: next, etag: '"v2"' })
  await downloadFile(spec, opts)
  assert.deepEqual(await readFile(d), next)
  assert.equal(s.log.at(-1)!.ifRange, '"v1"')
  assert.equal(await exists(`${d}.part.etag`), false)
  await s.close()
})
