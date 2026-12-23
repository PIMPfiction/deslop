import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { exportText } from '../../src/main/docs/export.ts'
import { importFiles } from '../../src/main/docs/import.ts'
import type { Block } from '../../src/shared/types.ts'

const dir = mkdtempSync(join(tmpdir(), 'deslop-docx-'))
const write = (name: string, data: Uint8Array | string) => (writeFileSync(join(dir, name), data), join(dir, name))
const has = (cmd: string, args: string[]) => {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const docx = (document: string, styles?: string) =>
  zipSync({
    'word/document.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:document ${W} xmlns:mc="x"><w:body>${document}</w:body></w:document>`),
    ...(styles ? { 'word/styles.xml': strToU8(`<?xml version="1.0"?><w:styles ${W}>${styles}</w:styles>`) } : {})
  })

test('round trip through our own exporter keeps text and structure', async () => {
  const blocks: Block[] = [
    { kind: 'title', text: 'On Walking Slowly' },
    { kind: 'heading', text: 'Part one' },
    { kind: 'subheading', text: 'Mornings & <evenings>' },
    { kind: 'paragraph', text: 'First line\nsecond line after a break.\tTabbed "quoted" text — ünïcödé, 😀.' },
    { kind: 'list-item', text: 'Bulleted item' },
    { kind: 'list-item', text: '2. Numbered item' },
    { kind: 'quote', text: 'A quoted paragraph.' },
    { kind: 'paragraph', text: 'Last paragraph.' }
  ]
  const data = await exportText({ format: 'docx', text: '', blocks: [...blocks, { kind: 'meta', text: 'bad\u0001char' }] })
  const [f] = await importFiles([write('round.docx', data)])
  assert.equal(f.error, undefined)
  assert.equal(f.kind, 'docx')
  assert.deepEqual(f.blocks, [...blocks, { kind: 'paragraph', text: 'badchar' }])
  assert.equal(f.text, f.blocks.map((b) => b.text).join('\n\n'))
})

test('plain text export splits paragraphs on blank lines and keeps single line breaks', async () => {
  const data = await exportText({ format: 'docx', text: 'One\ntwo\r\n\r\n\n  Three  \n\n' })
  const [f] = await importFiles([write('plain.docx', data)])
  assert.deepEqual(f.blocks, [
    { kind: 'paragraph', text: 'One\ntwo' },
    { kind: 'paragraph', text: 'Three' }
  ])
  const [empty] = await importFiles([write('empty.docx', await exportText({ format: 'docx', text: '' }))])
  assert.equal(empty.error, 'No text')
})

test('hand-written WordprocessingML: tracked changes, styles by name, breaks, fields, fallbacks', async () => {
  const styles =
    '<w:style w:type="paragraph" w:styleId="Balk1"><w:name w:val="heading 1"/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Alinti"><w:name w:val="Alıntı Özel"/><w:basedOn w:val="Quote"/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Baslik"><w:name w:val="Title"/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="H3"><w:name w:val="heading 3"/></w:style>'
  const doc =
    '<w:p><w:pPr><w:pStyle w:val="Baslik"/></w:pPr><w:r><w:t>Report</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pStyle w:val="Balk1"/><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Giriş</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t xml:space="preserve">Kept </w:t></w:r><w:del w:id="1"><w:r><w:delText>removed </w:delText></w:r></w:del>' +
    '<w:ins w:id="2"><w:r><w:t xml:space="preserve">inserted </w:t></w:r></w:ins><w:moveFrom><w:r><w:t>moved-away</w:t></w:r></w:moveFrom>' +
    '<w:r><w:t>text</w:t><w:tab/><w:t>after&#x9;tab &amp; &lt;b&gt; &#8220;q&#8221;</w:t><w:br/><w:t>new line</w:t></w:r></w:p>' +
    '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:t>Field result</w:t><w:noBreakHyphen/><w:t>ok</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr></w:pPr><w:r><w:t>Item one</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pStyle w:val="H3"/></w:pPr><w:r><w:t>Details</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold run-in heading</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold </w:t></w:r><w:r><w:t>but mixed</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b w:val="0"/></w:rPr><w:t>Not bold</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pStyle w:val="Alinti"/></w:pPr><w:r><w:t>Quoted via basedOn.</w:t></w:r></w:p>' +
    '<w:p><w:r><mc:AlternateContent><mc:Choice><w:t>Box</w:t></mc:Choice><mc:Fallback><w:t>Box</w:t></mc:Fallback></mc:AlternateContent></w:r></w:p>' +
    '<w:p><w:r><w:t>   </w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cell B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
  const [f] = await importFiles([write('hand.docx', docx(doc, styles))])
  assert.deepEqual(f.blocks, [
    { kind: 'title', text: 'Report' },
    { kind: 'heading', text: 'Giriş' },
    { kind: 'paragraph', text: 'Kept inserted text\tafter\ttab & <b> “q”\nnew line' },
    { kind: 'paragraph', text: 'Field result-ok' },
    { kind: 'list-item', text: 'Item one' },
    { kind: 'subheading', text: 'Details' },
    { kind: 'heading', text: 'Bold run-in heading' },
    { kind: 'paragraph', text: 'Bold but mixed' },
    { kind: 'paragraph', text: 'Not bold' },
    { kind: 'quote', text: 'Quoted via basedOn.' },
    { kind: 'paragraph', text: 'Box' },
    { kind: 'paragraph', text: 'Cell A' },
    { kind: 'paragraph', text: 'Cell B' }
  ])
})

test('text boxes and superseded formatting from tracked changes are ignored', async () => {
  const styles =
    '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/></w:style>'
  const doc =
    '<w:p><w:r><w:t>Outer starts</w:t></w:r><w:r><mc:AlternateContent><mc:Choice><w:drawing><wps:txbx><w:txbxContent>' +
    '<w:p><w:r><w:t>TEXT BOX</w:t></w:r></w:p></w:txbxContent></wps:txbx></w:drawing></mc:Choice></mc:AlternateContent></w:r>' +
    '<w:r><w:t xml:space="preserve"> and ends.</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:pPrChange><w:pPr><w:pStyle w:val="ListParagraph"/></w:pPr></w:pPrChange></w:pPr><w:r><w:t>Real heading</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:rPrChange><w:rPr><w:b/></w:rPr></w:rPrChange></w:rPr><w:t>Was bold once</w:t></w:r></w:p>'
  const [f] = await importFiles([write('changes.docx', docx(doc, styles))])
  assert.deepEqual(f.blocks, [
    { kind: 'paragraph', text: 'Outer starts and ends.' },
    { kind: 'heading', text: 'Real heading' },
    { kind: 'paragraph', text: 'Was bold once' }
  ])
})

test('a lone Heading 1 opening a document without a Title is the title', async () => {
  const styles = '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>'
  const p = (t: string, style = '') =>
    `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t>${t}</w:t></w:r></w:p>`
  const [one, two] = await importFiles([
    write('h1.docx', docx(p('Doc', 'Heading1') + p('Body.'), styles)),
    write('h1s.docx', docx(p('A', 'Heading1') + p('Body.') + p('B', 'Heading1'), styles))
  ])
  assert.deepEqual(one.blocks.map((b) => b.kind), ['title', 'paragraph'])
  assert.deepEqual(two.blocks.map((b) => b.kind), ['heading', 'paragraph', 'heading'])
})

test('DOCX errors: corrupt zip, zip without a document', async () => {
  const files = await importFiles([
    write('corrupt.docx', 'PK\u0003\u0004 definitely not a zip'),
    write('nodoc.docx', zipSync({ 'readme.txt': strToU8('hi') }))
  ])
  assert.deepEqual(files.map((f) => f.error), ['Not a readable DOCX', 'Not a readable DOCX'])
})

test('independent fixture from python-docx', { skip: !has('python3', ['-c', 'import docx']) && 'python-docx missing' }, async () => {
  const out = join(dir, 'pydocx.docx')
  const script = `
import sys, docx
d = docx.Document()
d.add_heading('Annual Letter', 0)
d.add_heading('Overview', 1)
p = d.add_paragraph('We grew ')
p.add_run('steadily').bold = True
p.add_run(' this year.')
d.add_heading('Numbers', 2)
d.add_paragraph('Revenue rose', style='List Bullet')
d.add_paragraph('Costs fell', style='List Number')
d.add_paragraph('Stay curious.', style='Quote')
d.save(sys.argv[1])`
  execFileSync('python3', ['-I', '-c', script, out])
  const [f] = await importFiles([out])
  assert.deepEqual(f.blocks, [
    { kind: 'title', text: 'Annual Letter' },
    { kind: 'heading', text: 'Overview' },
    { kind: 'paragraph', text: 'We grew steadily this year.' },
    { kind: 'subheading', text: 'Numbers' },
    { kind: 'list-item', text: 'Revenue rose' },
    { kind: 'list-item', text: 'Costs fell' },
    { kind: 'quote', text: 'Stay curious.' }
  ])
})
