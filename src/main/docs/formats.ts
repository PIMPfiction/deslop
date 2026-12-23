// HTML, ODT and RTF readers. Like the DOCX reader they keep paragraph structure and map headings,
// list items and quotes to block kinds; anything exotic degrades to plain paragraphs.
import { strFromU8, unzipSync } from 'fflate'
import type { Block, BlockKind } from '@shared/types'
import { decodeXml, walkXml } from './docx.ts'
import { checkBlocks, pick } from './limits.ts'
import { parseBlocks } from './structure.ts'

/** Collects text into blocks; `next` ends the current block and sets the kind of the following one. */
function collector(preserve = () => false) {
  const blocks: Block[] = []
  let text = ''
  let kind: BlockKind = 'paragraph'
  return {
    blocks,
    add: (s: string) => void (text += s),
    next(following: BlockKind = 'paragraph') {
      const t = preserve()
        ? text.replace(/^\n+/, '').trimEnd()
        : text
            .split('\n')
            .map((l) => l.replace(/ {2,}/g, ' ').trim())
            .join('\n')
            .trim()
      if (t) blocks.push({ kind, text: t }), checkBlocks(blocks.length)
      text = ''
      kind = following
    }
  }
}

// ---------- HTML ----------

// Quoted values stop at '<' so a tag that never closes costs no more than the distance to the next '<'.
const HTML_TAG = /<(\/?)([a-zA-Z][\w:-]*)((?:[^<>"']|"[^"<]*"|'[^'<]*')*)>/y
const LATIN1 = 'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'
const HTML_NAMED: Record<string, string> = Object.fromEntries([
  ...LATIN1.split(' ').map((n, i) => [n, String.fromCharCode(0xa0 + i)]),
  ...Object.entries({
    Abreve: 0x102, abreve: 0x103, Aogon: 0x104, aogon: 0x105, Cacute: 0x106, cacute: 0x107, Ccaron: 0x10c, ccaron: 0x10d,
    Dcaron: 0x10e, dcaron: 0x10f, Eogon: 0x118, eogon: 0x119, Ecaron: 0x11a, ecaron: 0x11b, Gbreve: 0x11e, gbreve: 0x11f,
    Idot: 0x130, imath: 0x131, inodot: 0x131, Lstrok: 0x141, lstrok: 0x142, Nacute: 0x143, nacute: 0x144, Ncaron: 0x147,
    ncaron: 0x148, Odblac: 0x150, odblac: 0x151, OElig: 0x152, oelig: 0x153, Rcaron: 0x158, rcaron: 0x159, Sacute: 0x15a,
    sacute: 0x15b, Scedil: 0x15e, scedil: 0x15f, Scaron: 0x160, scaron: 0x161, Tcedil: 0x162, tcedil: 0x163,
    Tcaron: 0x164, tcaron: 0x165, Uring: 0x16e, uring: 0x16f, Udblac: 0x170, udblac: 0x171, Yuml: 0x178, Zacute: 0x179,
    zacute: 0x17a, Zdot: 0x17b, zdot: 0x17c, Zcaron: 0x17d, zcaron: 0x17e, ensp: 0x2002, emsp: 0x2003, thinsp: 0x2009,
    zwnj: 0x200c, zwj: 0x200d, ndash: 0x2013, mdash: 0x2014, lsquo: 0x2018, rsquo: 0x2019, sbquo: 0x201a, ldquo: 0x201c,
    rdquo: 0x201d, bdquo: 0x201e, dagger: 0x2020, Dagger: 0x2021, bull: 0x2022, hellip: 0x2026, permil: 0x2030,
    prime: 0x2032, lsaquo: 0x2039, rsaquo: 0x203a, euro: 0x20ac, trade: 0x2122, minus: 0x2212, larr: 0x2190, rarr: 0x2192
  }).map(([n, c]) => [n, String.fromCharCode(c)])
])
const CONTAINER: Record<string, BlockKind> = { li: 'list-item', blockquote: 'quote', pre: 'meta' }
const BLOCK = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'main', 'aside', 'table', 'tr', 'td', 'th', 'dl', 'dt', 'dd',
  'figure', 'figcaption', 'caption', 'hr', 'address', 'ul', 'ol'
])
/** Elements whose content is raw text: skipped up to their end tag without being tokenised. */
const RAW = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'noscript', 'iframe'])
const SKIP_HTML = new Set(['head', 'template', 'svg', 'math', 'nav', 'button', 'select'])
const END_TAG = new Map<string, RegExp>()

export function htmlToBlocks(html: string): Block[] {
  const ctx: { tag: string; kind: BlockKind }[] = [] // open headings, list items, quotes and pre blocks
  const lists: number[] = [] // ctx depth at each open <ul>/<ol>
  let skip = 0
  const pre = () => ctx.some((c) => c.tag === 'pre')
  const out = collector(pre)
  const top = () => ctx.at(-1)?.kind ?? 'paragraph'
  // A single <h1> opening the document is its title; otherwise h1s are section headings.
  const single = (html.match(/<h1[\s>]/gi) ?? []).length === 1
  const heading = (level: number): BlockKind =>
    level === 1 && single && !out.blocks.length ? 'title' : level <= (single ? 2 : 1) ? 'heading' : 'subheading'
  let from = 0 // start of pending text; a stray '<' that opens no tag stays part of it
  const text = (end: number) => {
    if (from >= end || skip) return
    const t = decodeXml(html.slice(from, end), HTML_NAMED)
    out.add(pre() ? t : t.replace(/[ \t\n\r\f]+/g, ' '))
  }
  for (let i = 0; i < html.length; ) {
    const lt = html.indexOf('<', i)
    if (lt < 0) break
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const close = html.startsWith('<!--', lt) ? '-->' : '>'
      const end = html.indexOf(close, lt + 2)
      text(lt)
      if (end < 0) return (out.next(), out.blocks)
      i = from = end + close.length
      continue
    }
    HTML_TAG.lastIndex = lt
    const m = HTML_TAG.exec(html)
    if (!m) {
      i = lt + 1
      continue
    }
    text(lt)
    i = from = lt + m[0].length
    const [, slash, raw, attrs] = m
    const tag = raw.toLowerCase()
    const selfClosing = attrs.trimEnd().endsWith('/')
    if (RAW.has(tag)) {
      if (slash || selfClosing) continue
      let end = END_TAG.get(tag)
      if (!end) END_TAG.set(tag, (end = new RegExp(`</${tag}[\\s/>]`, 'gi')))
      end.lastIndex = i
      const found = end.exec(html)
      if (!found) return (out.next(), out.blocks) // unterminated: the rest is raw text
      i = from = found.index + found[0].length
    } else if (tag === 'body') {
      skip = 0 // </head> is optional
    } else if (SKIP_HTML.has(tag)) {
      if (!selfClosing) skip = Math.max(0, skip + (slash ? -1 : 1))
    } else if (skip) {
      continue
    } else if (tag === 'br') {
      out.add('\n')
    } else if (CONTAINER[tag] || /^h[1-6]$/.test(tag)) {
      out.next(top())
      const at = ctx.findLastIndex((c) => c.tag === tag)
      if (slash) {
        if (at >= 0) ctx.splice(at, 1)
      } else {
        // An unclosed <li> ends at the next <li> of the same list.
        if (tag === 'li' && at >= (lists.at(-1) ?? 0)) ctx.splice(at, 1)
        ctx.push({ tag, kind: CONTAINER[tag] ?? heading(Number(tag[1])) })
      }
      out.next(top())
    } else if (BLOCK.has(tag)) {
      if (tag === 'ul' || tag === 'ol') slash ? (ctx.length = Math.min(ctx.length, lists.pop() ?? 0)) : lists.push(ctx.length)
      out.next(top())
    }
  }
  text(html.length)
  out.next()
  return out.blocks
}

// ---------- ODT ----------

/** Style name -> kind for ODF built-in paragraph styles, following parent styles. */
function odfStyles(...xmls: string[]): Map<string, BlockKind | undefined> {
  const parent = new Map<string, string>()
  for (const xml of xmls)
    walkXml(xml, (e) => {
      if (e.type === 'open' && e.name === 'style:style' && e.attr('style:family') === 'paragraph')
        parent.set(e.attr('style:name') ?? '', e.attr('style:parent-style-name') ?? '')
    })
  const own = (name: string): BlockKind | undefined => {
    const n = name.replace(/_20_/g, ' ').toLowerCase()
    if (n === 'title') return 'title'
    if (n === 'subtitle' || /^heading [2-9]$/.test(n)) return 'subheading'
    if (n === 'heading 1') return 'heading'
    if (n === 'quote' || n.startsWith('quotation')) return 'quote'
    if (n === 'preformatted text') return 'meta'
    return undefined
  }
  const resolve = (name: string, depth = 0): BlockKind | undefined =>
    own(name) ?? (parent.get(name) && depth < 10 ? resolve(parent.get(name)!, depth + 1) : undefined)
  return new Map([...parent.keys()].map((n) => [n, resolve(n)]))
}

export function odtToBlocks(data: Uint8Array): Block[] {
  const files = unzipSync(data, { filter: pick('content.xml', 'styles.xml') })
  if (!files['content.xml']) throw new Error('No content.xml')
  const content = strFromU8(files['content.xml'])
  const styles = odfStyles(content, files['styles.xml'] ? strFromU8(files['styles.xml']) : '')
  const out = collector()
  let skip = 0
  let list = 0
  walkXml(content, (e) => {
    const open = e.type === 'open'
    if (e.type === 'text') return void (!skip && out.add(e.text))
    switch (e.name) {
      case 'text:tracked-changes':
      case 'text:note':
      case 'office:annotation':
        skip += open ? 1 : -1
        break
      case 'text:list-item':
        list += open ? 1 : -1
        break
      case 'text:h':
      case 'text:p':
        if (skip) break
        if (!open) return out.next()
        const level = Number(e.attr('text:outline-level') ?? 1)
        const styled = styles.get(e.attr('text:style-name') ?? '')
        out.next(styled ?? (e.name === 'text:h' ? (level <= 1 ? 'heading' : 'subheading') : list ? 'list-item' : 'paragraph'))
        break
      case 'text:s':
        if (open && !skip) out.add(' '.repeat(Math.min(1000, Math.max(1, Number(e.attr('text:c')) || 1))))
        break
      case 'text:tab':
        if (open && !skip) out.add('\t')
        break
      case 'text:line-break':
        if (open && !skip) out.add('\n')
        break
    }
  })
  return out.blocks
}

// ---------- RTF ----------

// Destinations whose text is not document content.
const RTF_SKIP = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'headerl', 'headerr', 'headerf', 'footer',
  'footerl', 'footerr', 'footerf', 'footnote', 'listtable', 'listoverridetable', 'rsidtbl', 'generator', 'xmlnstbl',
  'themedata', 'colorschememapping', 'datastore', 'latentstyles', 'fldinst', 'bkmkstart', 'bkmkend'
])
const RTF_CHAR: Record<string, string> = {
  par: '\n\n', sect: '\n\n', page: '\n\n', row: '\n\n', line: '\n', tab: '\t', cell: '\t', emdash: '—', endash: '–',
  lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”', bullet: '•', emspace: ' ', enspace: ' ', '~': '\u00a0', '_': '-'
}
/** \fcharsetN -> encoding of the font's \'hh bytes. */
const CHARSET: Record<string, string> = {
  '161': 'windows-1253', '162': 'windows-1254', '163': 'windows-1258', '177': 'windows-1255', '178': 'windows-1256',
  '186': 'windows-1257', '204': 'windows-1251', '222': 'windows-874', '238': 'windows-1250', '128': 'shift_jis',
  '129': 'euc-kr', '134': 'gbk', '136': 'big5'
}
const RTF_TOKEN = /\\([a-z]{1,32})(-?\d{1,10})? ?|\\'([0-9a-f]{2})|\\([^a-z])|([{}])|[\r\n]+|([^\\{}\r\n]+)/giy

const decoderFor = (encoding: string | undefined, fallback: TextDecoder) => {
  try {
    return encoding ? new TextDecoder(encoding) : fallback
  } catch {
    return fallback
  }
}

/** Font number -> decoder, from the charsets declared in the font table. */
function fontDecoders(src: string, fallback: TextDecoder): Map<string, TextDecoder> {
  const fonts = new Map<string, TextDecoder>()
  const start = src.indexOf('{\\fonttbl')
  if (start < 0) return fonts
  let depth = 0
  let end = start
  for (; end < src.length; end++) {
    if (src[end] === '\\') end++
    else if (src[end] === '{') depth++
    else if (src[end] === '}' && --depth === 0) break
  }
  let font = ''
  for (const [, f, charset] of src.slice(start, end).matchAll(/\\f(\d+)|\\fcharset(\d+)/g)) {
    if (f) font = f
    else if (font) fonts.set(font, decoderFor(CHARSET[charset], fallback))
  }
  return fonts
}

/** RTF is flattened to text (paragraphs on \par) and then structured like pasted text. */
export function rtfToBlocks(data: Uint8Array): Block[] {
  const src = new TextDecoder('latin1').decode(data)
  if (!src.startsWith('{\\rtf')) throw new Error('Not RTF')
  const ansi = decoderFor(`windows-${/\\ansicpg(\d+)/.exec(src)?.[1] ?? '1252'}`, new TextDecoder('windows-1252'))
  const fonts = fontDecoders(src, ansi)
  const stack: { skip: boolean; uc: number; font: string }[] = []
  let state = { skip: false, uc: 1, font: '' }
  let text = ''
  let bytes: number[] = []
  let pendingSkip = 0 // fallback characters still to drop after a \uN
  const flush = () => {
    if (bytes.length) text += (fonts.get(state.font) ?? ansi).decode(new Uint8Array(bytes))
    bytes = []
  }
  const emit = (s: string) => {
    flush()
    if (!state.skip) text += s
  }
  RTF_TOKEN.lastIndex = 0
  for (let m; (m = RTF_TOKEN.exec(src)); ) {
    const [, word, param, hex, symbol, brace, plain] = m
    if (pendingSkip) {
      if (hex) {
        pendingSkip--
        continue
      }
      if (plain) {
        const drop = Math.min(pendingSkip, plain.length)
        pendingSkip -= drop
        if (drop < plain.length) emit(plain.slice(drop))
        continue
      }
      if (word || symbol || brace) pendingSkip = 0
    }
    if (brace === '{') flush(), stack.push(state), (state = { ...state })
    else if (brace === '}') flush(), (state = stack.pop() ?? state)
    else if (hex) {
      if (!state.skip) bytes.push(parseInt(hex, 16))
    } else if (plain) emit(plain)
    else if (symbol === '*') state.skip = true
    else if (symbol) emit(RTF_CHAR[symbol] ?? (symbol === '\n' || symbol === '\r' ? '\n\n' : /[\\{}]/.test(symbol) ? symbol : ''))
    else if (word) {
      if (RTF_SKIP.has(word)) state.skip = true
      else if (word === 'bin') RTF_TOKEN.lastIndex += Math.max(0, Number(param ?? 0)) // raw binary payload
      else if (word === 'uc') state.uc = Number(param ?? 1)
      else if (word === 'f') flush(), (state.font = param ?? '')
      else if (word === 'u') {
        const code = Number(param)
        emit(String.fromCharCode(code < 0 ? code + 65536 : code))
        pendingSkip = state.uc
      } else if (RTF_CHAR[word]) emit(RTF_CHAR[word])
    }
  }
  emit('')
  const lines = text.split('\n').map((l) => l.trim())
  return parseBlocks(lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(), 'general')
}
