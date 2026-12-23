// Parsing runs on Electron's main process: hostile or degenerate input must stay fast and bounded.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { docxToBlocks } from '../../src/main/docs/docx.ts'
import { htmlToBlocks, odtToBlocks, rtfToBlocks } from '../../src/main/docs/formats.ts'
import { importFiles } from '../../src/main/docs/import.ts'
import { parseBlocks } from '../../src/main/docs/structure.ts'
import { PRESETS } from '../../src/shared/types.ts'

const LIMIT_MS = 100
const fast = (label: string, run: () => unknown) => {
  const t = performance.now()
  run()
  const ms = performance.now() - t
  assert.ok(ms < LIMIT_MS, `${label}: ${ms.toFixed(0)} ms`)
}
const docx = (body: string) =>
  zipSync({ 'word/document.xml': strToU8(`<w:document><w:body>${body}</w:body></w:document>`) })
const odt = (body: string) =>
  zipSync({ 'content.xml': strToU8(`<office:document-content><office:body><office:text>${body}</office:text></office:body></office:document-content>`) })

const N = 200_000
const DEGENERATE = [' ', '-', '#', 'a', '@', '<', '&', '\\', '{', '1', '.', '>', '|', '*', '\n'].map((c) => c.repeat(N))

test('plain-text parsing is linear on degenerate input, for every preset', () => {
  const inputs = [
    ...DEGENERATE,
    '#tag '.repeat(2000) + '😀',
    '#' + ' '.repeat(N) + 'x',
    '## Title' + ' #'.repeat(N / 2) + ' x',
    'Skills ' + ' '.repeat(N) + ', Python, Go',
    'a'.repeat(N) + '@example',
    '1'.repeat(N) + ' ' + '-'.repeat(N),
    'On ' + 'x'.repeat(N) + ' wrote',
    ('word ' + ' '.repeat(50)).repeat(3000),
    'A' + 'a'.repeat(N)
  ]
  for (const preset of PRESETS.map((p) => p.id))
    for (const [i, text] of inputs.entries()) fast(`${preset} #${i}`, () => parseBlocks(text, preset))
  // Lines of 26+ hashtags followed by something else used to backtrack exponentially.
  assert.deepEqual(parseBlocks('Post body here.\n\n' + '#tag '.repeat(40) + '😀', 'linkedin').map((b) => b.kind), [
    'title',
    'paragraph'
  ])
})

test('HTML, RTF, DOCX and ODT readers are linear on degenerate input', () => {
  for (const [i, s] of DEGENERATE.entries()) {
    fast(`html #${i}`, () => htmlToBlocks(s))
    fast(`html p #${i}`, () => htmlToBlocks(`<p>${s}</p>`))
    fast(`rtf #${i}`, () => rtfToBlocks(strToU8('{\\rtf1 ' + s + '}')))
    fast(`docx #${i}`, () => docxToBlocks(docx(`<w:p><w:r><w:t>${s}</w:t></w:r></w:p>`)))
    fast(`docx raw #${i}`, () => docxToBlocks(docx(s)))
    fast(`odt #${i}`, () => odtToBlocks(odt(s)))
  }
  for (const s of ['<!--', '<![CDATA[', '<?x', '<a x="', "<a x='", '<a ', '<b ', '&#', '&#x', '<p>a  \n', '<w:p>'])
    for (const reader of [htmlToBlocks, (x: string) => docxToBlocks(docx(x)), (x: string) => odtToBlocks(odt(x))])
      fast(`${s} x ${N / s.length}`, () => reader(s.repeat(N / s.length)))
  fast('rtf \\u skips', () => rtfToBlocks(strToU8('{\\rtf1 ' + '\\u233?'.repeat(N / 6) + '}')))
  fast('rtf groups', () => rtfToBlocks(strToU8('{\\rtf1 ' + '{'.repeat(N / 2) + '}'.repeat(N / 2) + '}')))
})

test('ODT space runs are clamped', () => {
  let blocks: ReturnType<typeof odtToBlocks> = []
  fast('text:s c=1e9', () => (blocks = odtToBlocks(odt('<text:p>a<text:s text:c="1000000000"/>b</text:p>'))))
  assert.deepEqual(blocks, [{ kind: 'paragraph', text: 'a b' }])
})

test('out-of-range character references become U+FFFD instead of failing the file', () => {
  assert.deepEqual(docxToBlocks(docx('<w:p><w:r><w:t>a &#x110000; &#55296; &#0; b</w:t></w:r></w:p>')), [
    { kind: 'paragraph', text: 'a \ufffd \ufffd \ufffd b' }
  ])
})

test('decompression bombs and block floods are refused with a short error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deslop-limits-'))
  // 65 MB of zeros compresses to ~64 KB.
  const bomb = zipSync({ 'word/document.xml': new Uint8Array(65 * 1024 * 1024) }, { level: 9 })
  const flood = zipSync({ 'word/document.xml': strToU8('<w:p><w:r><w:t>x</w:t></w:r></w:p>'.repeat(50_001)) })
  writeFileSync(join(dir, 'bomb.docx'), bomb)
  writeFileSync(join(dir, 'bomb.odt'), zipSync({ 'content.xml': new Uint8Array(65 * 1024 * 1024) }, { level: 9 }))
  writeFileSync(join(dir, 'flood.docx'), flood)
  writeFileSync(join(dir, 'flood.txt'), 'x\n\n'.repeat(50_001))
  const t = performance.now()
  const files = await importFiles(['bomb.docx', 'bomb.odt', 'flood.docx', 'flood.txt'].map((f) => join(dir, f)))
  assert.ok(performance.now() - t < 2000)
  assert.deepEqual(files.map((f) => f.error), Array(4).fill('Document is too large'))
})
