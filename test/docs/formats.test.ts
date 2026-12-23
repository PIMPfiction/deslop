import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { exportText } from '../../src/main/docs/export.ts'
import { htmlToBlocks, rtfToBlocks } from '../../src/main/docs/formats.ts'
import { importFiles } from '../../src/main/docs/import.ts'
import type { Block } from '../../src/shared/types.ts'

const dir = mkdtempSync(join(tmpdir(), 'deslop-formats-'))
const write = (name: string, data: Uint8Array | string) => (writeFileSync(join(dir, name), data), join(dir, name))
const soffice = (() => {
  try {
    execFileSync('soffice', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

test('HTML: headings, nested and unclosed list items, quotes, pre, entities, skipped content', () => {
  const html = `<!doctype html><html><head><title>Ignored</title><style>p{}</style></head><body>
  <nav>Menu</nav><h1 class=big>Field&nbsp;Notes</h1>
  <p>First   paragraph<br>second line &amp; &#8220;quotes&#8221; &mdash; done.</p>
  <script>alert('x')</script>
  <h2>Part</h2><h3>Detail</h3>
  <ul><li><p>Wrapped item</p></li><li>Unclosed item<li>Next item</ul>
  <blockquote><p>Quoted one.</p><p>Quoted two.</p></blockquote>
  <pre>  code
    indented</pre>
  <div>Trailing <b>bold</b> text</div></body></html>`
  assert.deepEqual(htmlToBlocks(html), [
    { kind: 'title', text: 'Field\u00a0Notes' },
    { kind: 'paragraph', text: 'First paragraph\nsecond line & “quotes” — done.' },
    { kind: 'heading', text: 'Part' },
    { kind: 'subheading', text: 'Detail' },
    { kind: 'list-item', text: 'Wrapped item' },
    { kind: 'list-item', text: 'Unclosed item' },
    { kind: 'list-item', text: 'Next item' },
    { kind: 'quote', text: 'Quoted one.' },
    { kind: 'quote', text: 'Quoted two.' },
    { kind: 'meta', text: '  code\n    indented' },
    { kind: 'paragraph', text: 'Trailing bold text' }
  ] satisfies Block[])
  assert.deepEqual(
    htmlToBlocks('<p>Intro</p><h1>A</h1><p>x</p><h1>B</h1><h2>b</h2>').map((b) => b.kind),
    ['paragraph', 'heading', 'paragraph', 'heading', 'subheading']
  )
})

test('HTML: optional </head>, self-closing skipped elements, raw script bodies, named entities', () => {
  assert.deepEqual(htmlToBlocks('<html><head><title>T <b>x</b></title><body><h1>Hello</h1><p>World is here.</p></body></html>'), [
    { kind: 'title', text: 'Hello' },
    { kind: 'paragraph', text: 'World is here.' }
  ])
  assert.deepEqual(htmlToBlocks('<p>Before<svg viewBox="0 0 1 1"/> after</p><p>Second.</p>'), [
    { kind: 'paragraph', text: 'Before after' },
    { kind: 'paragraph', text: 'Second.' }
  ])
  assert.deepEqual(htmlToBlocks('<script>if (a<b) document.write("<svg><nav>")</script><p>Visible.</p><style>p>a{}</style><p>Too.</p>'), [
    { kind: 'paragraph', text: 'Visible.' },
    { kind: 'paragraph', text: 'Too.' }
  ])
  assert.deepEqual(htmlToBlocks('<p>Gen&ccedil;lik &Ouml;zg&uuml;r caf&eacute; &scedil;&Scedil; &gbreve;&Gbreve; &imath;&Idot; &rsquo;&AElig;&bogus; 1 &lt; 2</p>'), [
    { kind: 'paragraph', text: 'Gençlik Özgür café şŞ ğĞ ıİ ’Æ&bogus; 1 < 2' }
  ])
  assert.deepEqual(htmlToBlocks('<p>a <b x="1" 2 < 3 and text</p>'), [{ kind: 'paragraph', text: 'a <b x="1" 2 < 3 and text' }])
})

test('RTF: table cells and rows, \\uN followed by a control word, font charsets', async () => {
  const rtf = (s: string) => rtfToBlocks(strToU8(s))
  assert.deepEqual(rtf('{\\rtf1\\ansi {\\trowd Name\\cell Age\\cell\\row}Next para.\\par}').map((b) => b.text), ['Name\tAge', 'Next para.'])
  assert.deepEqual(rtf('{\\rtf1\\ansi\\uc1 Caf\\u233\\par next line here.\\par}').map((b) => b.text), ['Café', 'next line here.'])
  assert.deepEqual(
    rtf("{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0\\fcharset0 Arial;}{\\f1\\fcharset162 Arial;}{\\f2\\fcharset238 Arial;}}\\f1 Ba\\'fe\\'fdk \\f2 \\'e8\\'ed \\f0 caf\\'e9.\\par}"),
    [{ kind: 'paragraph', text: 'Başık čí café.' }]
  )
  // \\bin payloads are raw bytes, even when they look like braces.
  assert.deepEqual(rtf('{\\rtf1\\ansi {\\pict\\bin4 }}}}}Hello world here.\\par}').map((b) => b.text), ['Hello world here.'])
})

test('RTF: code pages, unicode escapes, skipped destinations, fields, list bullets', async () => {
  const rtf =
    '{\\rtf1\\ansi\\ansicpg1254\\deff0{\\fonttbl{\\f0 Times New Roman;}}{\\colortbl;\\red0\\green0\\blue0;}' +
    '{\\*\\generator Hidden 1.0;}{\\info{\\title Hidden}}\n' +
    '\\pard Field Notes\\par\\par\n' +
    "\\pard Ba\\'fe\\'fdk ve \\u351?ehir \\u-10179\\'3f\\u-8704\\'3f \\ldblquote ok\\rdblquote\\emdash fine.\\line next line\\tab tabbed\\par\n" +
    '{\\field{\\*\\fldinst HYPERLINK "https://x.y"}{\\fldrslt link text}} after.\\par\n' +
    '{\\listtext \\u8226?\\tab}first item\\par{\\listtext \\u8226?\\tab}second item\\par\n' +
    '{\\footer Page 1\\par}escaped \\{braces\\} and \\\\ slash\\par}'
  const [f] = await importFiles([write('doc.rtf', rtf)])
  assert.equal(f.error, undefined)
  assert.deepEqual(f.blocks, [
    { kind: 'title', text: 'Field Notes' },
    { kind: 'paragraph', text: 'Başık ve şehir 😀 “ok”—fine.\nnext line\ttabbed' },
    { kind: 'paragraph', text: 'link text after.' },
    { kind: 'list-item', text: 'first item' },
    { kind: 'list-item', text: 'second item' },
    { kind: 'paragraph', text: 'escaped {braces} and \\ slash' }
  ])
})

test('ODT: styles through parents, outline levels, lists, spaces, tracked changes and notes skipped', async () => {
  const NS =
    'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"'
  const content = `<?xml version="1.0" encoding="UTF-8"?><office:document-content ${NS}><office:automatic-styles>
<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Title"/>
<style:style style:name="P2" style:family="paragraph" style:parent-style-name="Quotations"/>
</office:automatic-styles><office:body><office:text>
<text:tracked-changes><text:changed-region><text:deletion><text:p>deleted text</text:p></text:deletion></text:changed-region></text:tracked-changes>
<text:p text:style-name="P1">Report</text:p>
<text:h text:outline-level="1">Intro</text:h>
<text:p>One<text:s text:c="3"/>two<text:tab/>three<text:line-break/>four<text:note><text:note-citation>1</text:note-citation><text:note-body><text:p>Footnote</text:p></text:note-body></text:note> &amp; five.</text:p>
<text:h text:outline-level="2">Deeper</text:h>
<text:list><text:list-item><text:p>Item A</text:p></text:list-item><text:list-item><text:p>Item B</text:p></text:list-item></text:list>
<text:p text:style-name="P2">A quote.</text:p>
</office:text></office:body></office:document-content>`
  const [f, bad] = await importFiles([
    write('doc.odt', zipSync({ mimetype: strToU8('application/vnd.oasis.opendocument.text'), 'content.xml': strToU8(content) })),
    write('bad.odt', 'nope')
  ])
  assert.deepEqual(f.blocks, [
    { kind: 'title', text: 'Report' },
    { kind: 'heading', text: 'Intro' },
    { kind: 'paragraph', text: 'One two\tthree\nfour & five.' },
    { kind: 'subheading', text: 'Deeper' },
    { kind: 'list-item', text: 'Item A' },
    { kind: 'list-item', text: 'Item B' },
    { kind: 'quote', text: 'A quote.' }
  ])
  assert.equal(bad.error, 'Not a readable ODT')
})

test('LibreOffice conversions of an exported DOCX read back with their structure', { skip: !soffice && 'soffice not installed', timeout: 180_000 }, async () => {
  const blocks: Block[] = [
    { kind: 'title', text: 'Notes & <Things>' },
    { kind: 'heading', text: 'First' },
    { kind: 'subheading', text: 'Smaller' },
    { kind: 'paragraph', text: 'Çağrı “quoted” — a paragraph\nwith a break.' },
    { kind: 'list-item', text: 'apples' },
    { kind: 'list-item', text: 'pears' },
    { kind: 'quote', text: 'Quoted lines are indented.' },
    { kind: 'paragraph', text: 'Last 😀.' }
  ]
  const src = write('conv.docx', await exportText({ format: 'docx', text: '', blocks }))
  for (const fmt of ['odt', 'rtf', 'html'])
    execFileSync('soffice', ['--headless', `-env:UserInstallation=file://${join(dir, 'lo')}`, '--convert-to', fmt, '--outdir', dir, src], {
      stdio: 'ignore'
    })
  const [odt, rtf, html] = await importFiles(['odt', 'rtf', 'html'].map((e) => join(dir, `conv.${e}`)))
  assert.deepEqual(odt.blocks, blocks)
  // RTF and HTML lose some styling on the way out of LibreOffice; the text must survive intact.
  for (const f of [rtf, html]) {
    assert.equal(f.error, undefined)
    assert.deepEqual(f.blocks.map((b) => b.text), blocks.map((b) => b.text))
    assert.deepEqual(f.blocks.filter((b) => b.kind === 'list-item').map((b) => b.text), ['apples', 'pears'])
  }
})
