import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { importFiles } from '../../src/main/docs/import.ts'
import { countWords, joinBlocks } from '../../src/shared/blocks.ts'

const FIX = join(import.meta.dirname, 'fixtures')
const essay = JSON.parse(readFileSync(join(FIX, 'essay.json'), 'utf8')) as { title: string; paragraphs: string[] }
// {-} marks a line-break hyphen inside a word, {=} one at a real compound hyphen.
const expected = essay.paragraphs.map((p) => p.replace('{-}', '').replace('{=}', '-'))

const read = async (name: string) => (await importFiles([join(FIX, name)]))[0]

for (const [file, pages, title] of [
  ['essay.pdf', 3, false],
  ['indent.pdf', 2, false],
  ['twocol.pdf', 1, true],
  ['reportlab.pdf', 2, true]
] as const) {
  test(`${file}: exact paragraphs, no running headers or page numbers`, async () => {
    const f = await read(file)
    assert.equal(f.error, undefined)
    assert.equal(f.kind, 'pdf')
    assert.equal(f.pages, pages)
    const want = [...(title ? [{ kind: 'title', text: essay.title }] : []), ...expected.map((text) => ({ kind: 'paragraph', text }))]
    assert.deepEqual(f.blocks, want)
    assert.equal(f.text, joinBlocks(f.blocks))
    assert.equal(f.words, countWords(f.text))
    assert.doesNotMatch(f.text, /Draft|Page \d|ON WALKING SLOWLY|- \d -/)
    assert.match(f.text, /the extraordinary thing/)
    assert.match(f.text, /a well-known smell/)
  })
}

test('structured.pdf: title, heading tiers, bold subheading, list items without bullet glyphs', async () => {
  const f = await read('structured.pdf')
  assert.deepEqual(
    f.blocks.map((b) => [b.kind, b.text.slice(0, 24)]),
    [
      ['title', 'Field Notes'],
      ['paragraph', expected[0].slice(0, 24)],
      ['paragraph', expected[1].slice(0, 24)],
      ['heading', 'Walking'],
      ['paragraph', expected[3].slice(0, 24)],
      ['subheading', 'What I carried'],
      ['list-item', 'A canvas bag with a brok'],
      ['list-item', expected[5].slice(0, 24)],
      ['list-item', 'Shoes that do not pinch.'],
      ['subheading', 'A short bold line'],
      ['paragraph', expected[4].slice(0, 24)]
    ]
  )
  assert.equal(f.blocks[7].text, expected[5])
})

test('numbered section headings in a larger bold face are headings, not list items', async () => {
  const f = await read('numbered.pdf')
  assert.deepEqual(
    f.blocks.map((b) => [b.kind, b.text]),
    [
      ['title', essay.title],
      ['heading', '1. Introduction'],
      ['paragraph', expected[0]],
      ['heading', '2. Methods'],
      ['paragraph', expected[0]]
    ]
  )
})

test('PDF errors: no text layer, password, corrupt, empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deslop-pdf-'))
  writeFileSync(join(dir, 'corrupt.pdf'), '%PDF-1.7\nthis is not really a pdf\n%%EOF')
  writeFileSync(join(dir, 'empty.pdf'), '')
  const files = await importFiles([
    join(FIX, 'scanned.pdf'),
    join(FIX, 'encrypted.pdf'),
    join(dir, 'corrupt.pdf'),
    join(dir, 'empty.pdf')
  ])
  assert.deepEqual(
    files.map((f) => [f.name, f.error, f.text, f.blocks.length]),
    [
      ['scanned.pdf', 'No text layer', '', 0],
      ['encrypted.pdf', 'Password-protected PDF', '', 0],
      ['corrupt.pdf', 'Not a readable PDF', '', 0],
      ['empty.pdf', 'Not a readable PDF', '', 0]
    ]
  )
  assert.equal(files[0].pages, 1)
})
