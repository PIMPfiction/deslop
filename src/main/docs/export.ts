import { strToU8, zipSync } from 'fflate'
import type { Block, ExportFormat } from '@shared/types'
import { LIST_MARKER, renderBlock, renderBlocks } from '../../shared/blocks.ts'

export interface ExportRequest {
  format: ExportFormat
  text: string
  blocks?: Block[]
}

/** List items that carry their own marker ("1.", "a)") keep it and are not bulleted again. */
const marked = (b: Block) => b.kind === 'list-item' && LIST_MARKER.test(b.text)

export async function exportText({ format, text, blocks }: ExportRequest): Promise<Uint8Array> {
  if (format === 'docx') return docx(blocks ?? plainBlocks(text))
  if (format === 'pdf') throw new Error('PDF is rendered from printableHtml()')
  if (!blocks) return strToU8(text)
  return strToU8((format === 'md' ? blocks.map(markdown).join('\n\n') : renderBlocks(blocks)) + '\n')
}

/** Without blocks, paragraphs are separated by blank lines and keep their single line breaks. */
const plainBlocks = (text: string): Block[] =>
  text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n\s*/)
    .map((t) => t.trimEnd())
    .filter(Boolean)
    .map((t) => ({ kind: 'paragraph', text: t }))

const HEADING_MARK: Partial<Record<Block['kind'], string>> = { title: '# ', heading: '## ', subheading: '### ' }
const markdown = (b: Block) => (HEADING_MARK[b.kind] ?? '') + renderBlock(b)

// ---------- DOCX ----------

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
// Characters XML 1.0 forbids; Word refuses the whole file if one slips through.
const INVALID_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

const esc = (s: string) =>
  s.replace(INVALID_XML, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

const STYLE: Record<Block['kind'], string | null> = {
  title: 'Title',
  heading: 'Heading1',
  subheading: 'Heading2',
  quote: 'Quote',
  'list-item': 'ListParagraph',
  paragraph: null,
  meta: null
}

function runs(text: string): string {
  const parts = text.split('\n').map((line) =>
    line
      .split('\t')
      .map((t) => (t ? `<w:t xml:space="preserve">${esc(t)}</w:t>` : ''))
      .join('<w:tab/>')
  )
  return `<w:r>${parts.join('<w:br/>')}</w:r>`
}

function paragraph(b: Block): string {
  const { kind, text } = b
  const style = STYLE[kind]
  const bullet = kind === 'list-item' && !marked(b)
  const props =
    (style ? `<w:pStyle w:val="${style}"/>` : '') + (bullet ? '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>' : '')
  return `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ''}${runs(text)}</w:p>`
}

const CONTENT_TYPES = `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`

const RELS = `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`

const DOC_RELS = `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>`

const style = (id: string, name: string, ppr: string, rpr: string, extra = '') =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>${extra}<w:qFormat/><w:pPr>${ppr}</w:pPr><w:rPr>${rpr}</w:rPr></w:style>`

const STYLES = `${XML}<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Georgia" w:hAnsi="Georgia" w:eastAsia="Georgia" w:cs="Georgia"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="312" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${[
  style('Title', 'Title', '<w:spacing w:after="240" w:line="240" w:lineRule="auto"/>', '<w:b/><w:sz w:val="44"/><w:szCs w:val="44"/>'),
  style('Heading1', 'heading 1', '<w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/>', '<w:b/><w:sz w:val="32"/><w:szCs w:val="32"/>'),
  style('Heading2', 'heading 2', '<w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="1"/>', '<w:b/><w:sz w:val="26"/><w:szCs w:val="26"/>'),
  style('Quote', 'Quote', '<w:ind w:left="720" w:right="720"/>', '<w:i/>'),
  style('ListParagraph', 'List Paragraph', '<w:spacing w:after="80"/><w:ind w:left="720"/>', '')
].join('')}</w:styles>`

const NUMBERING = `${XML}<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`

function docx(blocks: Block[]): Uint8Array {
  const body = (blocks.length ? blocks.map(paragraph) : ['<w:p/>']).join('')
  const document = `${XML}<w:document xmlns:w="${W}"><w:body>${body}<w:sectPr><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`
  return zipSync({
    '[Content_Types].xml': strToU8(CONTENT_TYPES),
    '_rels/.rels': strToU8(RELS),
    'word/document.xml': strToU8(document),
    'word/_rels/document.xml.rels': strToU8(DOC_RELS),
    'word/styles.xml': strToU8(STYLES),
    'word/numbering.xml': strToU8(NUMBERING)
  })
}

// ---------- PDF (printed by Electron) ----------

const escHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const TAG: Record<Block['kind'], string> = {
  title: 'h1',
  heading: 'h2',
  subheading: 'h3',
  paragraph: 'p',
  meta: 'p',
  quote: 'blockquote',
  'list-item': 'li'
}

export function printableHtml(text: string, title: string, blocks?: Block[]): string {
  let body = ''
  // Items with their own marker keep it as text, so numbering survives interruptions and letters.
  let list: string | null = null
  for (const b of blocks ?? plainBlocks(text)) {
    const type = b.kind !== 'list-item' ? null : marked(b) ? '<ul class="marked">' : '<ul>'
    if (list !== type) body += (list ? '</ul>' : '') + (type ?? '')
    list = type
    body += `<${TAG[b.kind]}>${escHtml(b.text).replace(/\n/g, '<br>')}</${TAG[b.kind]}>`
  }
  if (list) body += '</ul>'
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escHtml(title)}</title><style>
@page { margin: 22mm 20mm }
html { font: 11pt/1.5 Georgia, Charter, 'Iowan Old Style', 'Times New Roman', serif; color: #111 }
body { margin: 0; overflow-wrap: break-word; hyphens: auto }
p, ul, blockquote { margin: 0 0 0.8em }
h1, h2, h3 { line-height: 1.25; break-after: avoid; font-weight: 600 }
h1 { font-size: 20pt; margin: 0 0 0.7em }
h2 { font-size: 14pt; margin: 1.4em 0 0.5em }
h3 { font-size: 12pt; margin: 1.2em 0 0.4em }
ul { padding-left: 1.4em }
ul.marked { list-style: none; padding-left: 0.4em }
li { margin: 0 0 0.3em }
blockquote { margin-left: 1.5em; padding-left: 0.8em; border-left: 2px solid #ccc; font-style: italic }
p, li { orphans: 3; widows: 3 }
</style></head><body>${body}</body></html>
`
}
