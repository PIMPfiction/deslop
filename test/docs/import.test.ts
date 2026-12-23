import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeText, importFiles, kindOf } from '../../src/main/docs/import.ts'

const dir = mkdtempSync(join(tmpdir(), 'deslop-import-'))
const write = (name: string, data: Uint8Array | string) => (writeFileSync(join(dir, name), data), join(dir, name))

const utf16 = (s: string, be: boolean) => {
  const out = new Uint8Array(2 + s.length * 2)
  out.set(be ? [0xfe, 0xff] : [0xff, 0xfe])
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    out.set(be ? [c >> 8, c & 255] : [c & 255, c >> 8], 2 + i * 2)
  }
  return out
}

test('kindOf maps extensions case-insensitively', () => {
  assert.deepEqual(
    ['a.PDF', 'b.docx', 'c.txt', 'd.md', 'e.markdown', 'f.odt', 'g.RTF', 'h.htm', 'i.doc', 'j', 'k.pdf.exe'].map(kindOf),
    ['pdf', 'docx', 'txt', 'md', 'md', 'odt', 'rtf', 'html', null, null, null]
  )
})

test('decodeText: UTF-8 with and without BOM, UTF-16 LE/BE, Windows-1252 fallback, newlines', () => {
  const s = 'Çağrı “quoted” — ünïcödé\r\nline two\rline three'
  const want = 'Çağrı “quoted” — ünïcödé\nline two\nline three'
  const utf8 = new TextEncoder().encode(s)
  assert.equal(decodeText(utf8), want)
  assert.equal(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8])), want)
  assert.equal(decodeText(utf16(s, false)), want)
  assert.equal(decodeText(utf16(s, true)), want)
  // "café “x”" in Windows-1252: é = E9, curly quotes = 93/94; invalid as UTF-8.
  assert.equal(decodeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x20, 0x93, 0x78, 0x94])), 'café “x”')
})

test('txt and md imports produce blocks, text and word counts', async () => {
  const [txt, md] = await importFiles([
    write('notes.txt', new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('Field Notes\r\n\r\nOne two three.\r\n\r\nFour five.')])),
    write('post.md', '# Title\n\nSome **bold** text and a [link](https://x.y).\n\n## Part\n\n- one\n- two\n\n> quote')
  ])
  assert.deepEqual(txt, {
    name: 'notes.txt',
    path: join(dir, 'notes.txt'),
    kind: 'txt',
    text: 'Field Notes\n\nOne two three.\n\nFour five.',
    blocks: [
      { kind: 'title', text: 'Field Notes' },
      { kind: 'paragraph', text: 'One two three.' },
      { kind: 'paragraph', text: 'Four five.' }
    ],
    words: 7
  })
  assert.deepEqual(md.blocks, [
    { kind: 'title', text: 'Title' },
    { kind: 'paragraph', text: 'Some **bold** text and a [link](https://x.y).' },
    { kind: 'heading', text: 'Part' },
    { kind: 'list-item', text: 'one' },
    { kind: 'list-item', text: 'two' },
    { kind: 'quote', text: 'quote' }
  ])
  assert.equal(md.kind, 'md')
})

test('per-file errors never throw: unsupported, missing, directory, oversize, empty', async () => {
  const big = write('big.txt', '')
  truncateSync(big, 50 * 1024 * 1024 + 1) // sparse, nothing is read
  mkdirSync(join(dir, 'folder.txt'))
  const files = await importFiles([
    write('legacy.doc', 'x'),
    join(dir, 'missing.txt'),
    join(dir, 'folder.txt'),
    big,
    write('blank.md', ' \n\n\t\n'),
    write('ok.txt', 'fine')
  ])
  assert.deepEqual(
    files.map((f) => [f.name, f.error, f.text, f.words]),
    [
      ['legacy.doc', 'Unsupported file type', '', 0],
      ['missing.txt', 'File not found', '', 0],
      ['folder.txt', 'Not a file', '', 0],
      ['big.txt', 'File is over 50 MB', '', 0],
      ['blank.md', 'No text', '', 0],
      ['ok.txt', undefined, 'fine', 1]
    ]
  )
})
