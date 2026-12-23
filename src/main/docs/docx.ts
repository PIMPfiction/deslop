// Minimal WordprocessingML reader: paragraphs, runs, tabs, breaks and tracked changes, with paragraph
// styles mapped to block kinds. Text boxes and headers/footers are ignored.
import { strFromU8, unzipSync } from 'fflate'
import type { Block, BlockKind } from '@shared/types'
import { checkBlocks, pick } from './limits.ts'

// '<' cannot occur inside an XML tag, which keeps every match attempt bounded by the next '<'.
const TAG = /<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y
const ENTITY = /&(?:#x([\da-f]{1,6})|#(\d{1,7})|(\w{1,32}));/gi
const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }

const codePoint = (n: number) => (n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : '\ufffd')

export const decodeXml = (s: string, named: Record<string, string> = NAMED) =>
  s.includes('&')
    ? s.replace(ENTITY, (m, hex: string, dec: string, name: string) =>
        hex || dec ? codePoint(parseInt(hex || dec, hex ? 16 : 10)) : (named[name] ?? NAMED[name] ?? m)
      )
    : s

const ATTR = new Map<string, RegExp>()
const attr = (attrs: string, name: string) => {
  let re = ATTR.get(name)
  if (!re) ATTR.set(name, (re = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)))
  const m = re.exec(attrs)
  return m ? decodeXml(m[1] ?? m[2]) : null
}

type XmlEvent = { type: 'open' | 'close' | 'text'; name: string; attr: (n: string) => string | null; text: string }

/** Calls `visit` for each start tag, end tag and text node, in document order. Linear in the input. */
export function walkXml(xml: string, visit: (e: XmlEvent) => void): void {
  let from = 0 // start of pending text; a stray '<' that opens no tag stays part of it
  const text = (end: number) => {
    const t = from < end ? decodeXml(xml.slice(from, end)) : ''
    if (t) visit({ type: 'text', name: '', attr: () => null, text: t })
  }
  for (let lt = xml.indexOf('<'); lt >= 0; lt = xml.indexOf('<', lt + 1)) {
    const special = xml.startsWith('<!--', lt) ? '-->' : xml.startsWith('<![CDATA[', lt) ? ']]>' : xml[lt + 1] === '?' || xml[lt + 1] === '!' ? '>' : ''
    if (special) {
      const end = xml.indexOf(special, lt + 2)
      if (end < 0) return text(lt)
      text(lt)
      if (special === ']]>') visit({ type: 'text', name: '', attr: () => null, text: xml.slice(lt + 9, end) })
      lt = end + special.length - 1
      from = lt + 1
      continue
    }
    TAG.lastIndex = lt
    const m = TAG.exec(xml)
    if (!m) continue
    text(lt)
    const [whole, slash, name, attrs, selfClose] = m
    const e = { name, attr: (n: string) => attr(attrs, n), text: '' }
    if (!slash) visit({ ...e, type: 'open' })
    if (slash || selfClose) visit({ ...e, type: 'close' })
    lt += whole.length - 1
    from = lt + 1
  }
  text(xml.length)
}

interface Style {
  kind?: BlockKind
  basedOn?: string
}

/** Style id -> kind, from built-in style names (always English in styles.xml) and outline levels. */
function readStyles(xml: string | undefined): Map<string, BlockKind | undefined> {
  const styles = new Map<string, Style>()
  let cur: Style | null = null
  if (xml)
    walkXml(xml, (e) => {
      if (e.type === 'open' && e.name === 'w:style' && e.attr('w:type') === 'paragraph') {
        cur = {}
        styles.set(e.attr('w:styleId') ?? '', cur)
      } else if (e.type === 'close' && e.name === 'w:style') cur = null
      else if (cur && e.type === 'open') {
        const val = e.attr('w:val') ?? ''
        if (e.name === 'w:name') cur.kind ??= kindOfStyleName(val.toLowerCase())
        else if (e.name === 'w:basedOn') cur.basedOn = val
        else if (e.name === 'w:outlineLvl') cur.kind ??= val === '0' ? 'heading' : 'subheading'
      }
    })
  const resolve = (id: string, depth = 0): BlockKind | undefined => {
    const s = styles.get(id)
    return s?.kind ?? (s?.basedOn && depth < 10 ? resolve(s.basedOn, depth + 1) : undefined)
  }
  return new Map([...styles.keys()].map((id) => [id, resolve(id)]))
}

function kindOfStyleName(name: string): BlockKind | undefined {
  if (name === 'title') return 'title'
  if (name === 'subtitle' || /^heading [2-9]$/.test(name)) return 'subheading'
  if (name === 'heading 1') return 'heading'
  if (name.includes('quote')) return 'quote'
  if (name.startsWith('list')) return 'list-item'
  return undefined
}

const IGNORE = new Set(['w:del', 'w:moveFrom', 'mc:Fallback', 'w:txbxContent', 'w:pPrChange', 'w:rPrChange'])

export function docxToBlocks(data: Uint8Array): Block[] {
  const files = unzipSync(data, { filter: pick('word/document.xml', 'word/styles.xml') })
  const doc = files['word/document.xml']
  if (!doc) throw new Error('No word/document.xml')
  const styles = readStyles(files['word/styles.xml'] && strFromU8(files['word/styles.xml']))

  interface P {
    kind?: BlockKind
    text: string
    plain: number
    bold: number
  }
  const blocks: (Block & { h1?: boolean })[] = []
  const stack: P[] = []
  let ignore = 0 // inside deleted or moved-from text, text boxes, fallback copies, or superseded formatting
  let inRun = false
  let inText = false
  let runBold = false
  walkXml(strFromU8(doc), (e) => {
    const p = stack.at(-1)
    if (IGNORE.has(e.name)) return void (ignore += e.type === 'open' ? 1 : -1)
    if (ignore) return
    if (e.type === 'text') {
      if (p && inText) {
        p.text += e.text
        if (e.text.trim()) runBold ? (p.bold += e.text.length) : (p.plain += e.text.length)
      }
      return
    }
    const open = e.type === 'open'
    switch (e.name) {
      case 'w:p':
        if (open) stack.push({ text: '', plain: 0, bold: 0 })
        else {
          const done = stack.pop()!
          const text = done.text.split('\n').map((l) => l.trimEnd()).join('\n').trim()
          if (!text) break
          let kind = done.kind ?? 'paragraph'
          if (kind === 'paragraph' && done.bold && !done.plain && text.length <= 80 && !/[.!?…,;]$/.test(text))
            kind = 'heading'
          blocks.push({ kind, text, h1: done.kind === 'heading' })
          checkBlocks(blocks.length)
        }
        break
      case 'w:pStyle':
        if (open && p) p.kind = styles.get(e.attr('w:val') ?? '') ?? p.kind
        break
      case 'w:numPr':
        if (open && p && (!p.kind || p.kind === 'paragraph')) p.kind = 'list-item'
        break
      case 'w:outlineLvl':
        if (open && p && !p.kind) p.kind = e.attr('w:val') === '0' ? 'heading' : 'subheading'
        break
      case 'w:r':
        inRun = open
        if (open) runBold = false
        break
      case 'w:b':
        if (open && inRun) runBold = !['0', 'false', 'off'].includes(e.attr('w:val') ?? '')
        break
      case 'w:t':
        inText = open
        break
      case 'w:tab':
        if (open && inRun && p) p.text += '\t'
        break
      case 'w:br':
      case 'w:cr':
        if (open && inRun && p) p.text += '\n'
        break
      case 'w:noBreakHyphen':
        if (open && p) p.text += '-'
        break
    }
  })
  // A lone Heading 1 opening a document without a Title style is the title.
  const h1s = blocks.filter((b) => b.h1)
  if (!blocks.some((b) => b.kind === 'title') && h1s.length === 1 && blocks[0] === h1s[0]) blocks[0].kind = 'title'
  return blocks.map(({ kind, text }) => ({ kind, text }))
}
