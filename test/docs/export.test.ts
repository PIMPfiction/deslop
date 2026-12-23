import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strFromU8, unzipSync } from 'fflate'
import { exportText, printableHtml } from '../../src/main/docs/export.ts'
import { importFiles } from '../../src/main/docs/import.ts'
import type { Block } from '../../src/shared/types.ts'

const dir = mkdtempSync(join(tmpdir(), 'deslop-export-'))
const which = (cmd: string) => {
  try {
    return execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' }).trim().split('\n')[0]
  } catch {
    return null
  }
}
type Playwright = {
  chromium: {
    launch(): Promise<{
      newPage(): Promise<{ setContent(html: string): Promise<void>; pdf(options: object): Promise<unknown> }>
      close(): Promise<void>
    }>
  }
}
const playwright = (() => {
  try {
    return createRequire(import.meta.url)('playwright') as Playwright
  } catch {
    return null
  }
})()

const blocks: Block[] = [
  { kind: 'title', text: 'Notes & <Things>' },
  { kind: 'heading', text: 'First' },
  { kind: 'subheading', text: 'Smaller' },
  { kind: 'paragraph', text: 'A paragraph\nwith a break.' },
  { kind: 'list-item', text: 'apples' },
  { kind: 'list-item', text: 'pears\nand more' },
  { kind: 'list-item', text: '1. first' },
  { kind: 'quote', text: 'Quoted\nlines' },
  { kind: 'meta', text: 'Best,\nJo' }
]
const text = (b: Uint8Array) => new TextDecoder().decode(b)

test('txt and md: verbatim without blocks, markers from blocks', async () => {
  assert.equal(text(await exportText({ format: 'txt', text: 'a\n\nb ü' })), 'a\n\nb ü')
  assert.equal(text(await exportText({ format: 'md', text: '# kept' })), '# kept')
  assert.equal(
    text(await exportText({ format: 'md', text: '', blocks })),
    '# Notes & <Things>\n\n## First\n\n### Smaller\n\nA paragraph\nwith a break.\n\n- apples\n\n- pears\nand more\n\n1. first\n\n> Quoted\n> lines\n\nBest,\nJo\n'
  )
  assert.equal(
    text(await exportText({ format: 'txt', text: '', blocks: blocks.slice(3, 8) })),
    'A paragraph\nwith a break.\n\n- apples\n\n- pears\nand more\n\n1. first\n\n> Quoted\n> lines\n'
  )
  await assert.rejects(exportText({ format: 'pdf', text: 'x' }))
})

test('docx package: expected parts, well-formed XML, styles and numbering wired', async () => {
  const files = unzipSync(await exportText({ format: 'docx', text: '', blocks }))
  assert.deepEqual(Object.keys(files).sort(), [
    '[Content_Types].xml',
    '_rels/.rels',
    'word/_rels/document.xml.rels',
    'word/document.xml',
    'word/numbering.xml',
    'word/styles.xml'
  ])
  const doc = strFromU8(files['word/document.xml'])
  assert.match(doc, /<w:pStyle w:val="Title"\/><\/w:pPr><w:r><w:t xml:space="preserve">Notes &amp; &lt;Things&gt;<\/w:t>/)
  assert.equal(doc.match(/<w:numId w:val="1"\/>/g)?.length, 2) // numbered item is not bulleted again
  assert.equal(doc.match(/<w:br\/>/g)?.length, 4)
  for (const id of ['Title', 'Heading1', 'Heading2', 'Quote', 'ListParagraph'])
    assert.match(strFromU8(files['word/styles.xml']), new RegExp(`w:styleId="${id}"`))
  const python = which('python3')
  if (python) {
    for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name.replace(/\W/g, '_')), data)
    const parts = Object.keys(files).map((n) => join(dir, n.replace(/\W/g, '_')))
    execFileSync(python, ['-I', '-c', 'import sys, xml.dom.minidom as m\nfor p in sys.argv[1:]: m.parse(p)', ...parts])
  }
})

test('docx opens and converts in LibreOffice', { skip: !which('soffice') && 'soffice not installed', timeout: 120_000 }, async () => {
  const file = join(dir, 'lo.docx')
  writeFileSync(file, await exportText({ format: 'docx', text: '', blocks }))
  execFileSync('soffice', ['--headless', `-env:UserInstallation=file://${join(dir, 'lo-profile')}`, '--convert-to', 'txt:Text', '--outdir', dir, file], {
    stdio: 'ignore',
    timeout: 110_000
  })
  const out = readFileSync(join(dir, 'lo.txt'), 'utf8').replace(/^\ufeff/, '')
  for (const b of blocks) for (const line of b.text.split('\n')) assert.ok(out.includes(line), `missing "${line}"`)
  assert.match(out, /^\s*[-•]\s*apples$/m) // LibreOffice writes bullets as "-" in plain text
})

test('printableHtml: escaped, structured, print-ready', () => {
  const html = printableHtml('', 'A <title> & "quotes"', blocks)
  assert.match(html, /<title>A &lt;title&gt; &amp; &quot;quotes&quot;<\/title>/)
  assert.match(html, /@page \{ margin: 22mm 20mm \}/)
  assert.match(html, /11pt\/1\.5/)
  assert.match(
    html,
    /<h1>Notes &amp; &lt;Things&gt;<\/h1><h2>First<\/h2><h3>Smaller<\/h3><p>A paragraph<br>with a break\.<\/p><ul><li>apples<\/li><li>pears<br>and more<\/li><\/ul><ul class="marked"><li>1\. first<\/li><\/ul><blockquote>Quoted<br>lines<\/blockquote><p>Best,<br>Jo<\/p>/
  )
  assert.match(printableHtml('One\n\nTwo <b>\nthree', 'x'), /<body><p>One<\/p><p>Two &lt;b&gt;<br>three<\/p><\/body>/)
})

test('printableHtml keeps numbering across an interruption and letter markers', () => {
  const html = printableHtml('', 't', [
    { kind: 'list-item', text: '1. Install the CLI.' },
    { kind: 'paragraph', text: 'You need admin rights.' },
    { kind: 'list-item', text: '2. Log in.' },
    { kind: 'list-item', text: 'a) optional step' }
  ])
  assert.match(
    html,
    /<body><ul class="marked"><li>1\. Install the CLI\.<\/li><\/ul><p>You need admin rights\.<\/p><ul class="marked"><li>2\. Log in\.<\/li><li>a\) optional step<\/li><\/ul><\/body>/
  )
  assert.match(html, /ul\.marked \{ list-style: none/)
})

test('printed PDF re-imports to the same blocks', { skip: !playwright && 'playwright not available', timeout: 60_000 }, async () => {
  const essay = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'essay.json'), 'utf8')) as { paragraphs: string[] }
  const source: Block[] = [
    { kind: 'title', text: 'On Walking Slowly' },
    ...essay.paragraphs.slice(0, 3).map((p) => ({ kind: 'paragraph' as const, text: p.replace(/\{[-=]\}/, '') })),
    { kind: 'heading', text: 'Later' },
    ...essay.paragraphs.slice(3).map((p) => ({ kind: 'paragraph' as const, text: p.replace(/\{[-=]\}/, '-') }))
  ]
  const browser = await playwright!.chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent(printableHtml('', 'Essay', source))
    const file = join(dir, 'printed.pdf')
    await page.pdf({ path: file, format: 'A4', preferCSSPageSize: true })
    const [f] = await importFiles([file])
    assert.deepEqual(f.blocks, source)
  } finally {
    await browser.close()
  }
})
