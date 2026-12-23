// Text extraction from PDFs with paragraph and heading reconstruction. The detector scores
// paragraph-sized segments, so line joins, paragraph breaks and reading order matter more than layout.
import type { Block, BlockKind } from '@shared/types'
import { ENUM_MARKER, LIST_MARKER } from '../../shared/blocks.ts'

type Pdfjs = typeof import('pdfjs-dist/legacy/build/pdf.mjs')

type Content = Awaited<ReturnType<import('pdfjs-dist/legacy/build/pdf.mjs').PDFPageProxy['getTextContent']>>
type Item = Extract<Content['items'][number], { str: string }>

interface Line {
  page: number
  /** 0 = full width, 1 = left column, 2 = right column. */
  col: number
  x0: number
  x1: number
  y: number
  /** Font size and weight of the runs that contribute most characters. */
  size: number
  bold: boolean
  text: string
}

interface Para {
  page: number
  size: number
  bold: boolean
  text: string
  lines: number
  firstIndented: boolean
  allIndented: boolean
}

let pdfjs: Promise<Pdfjs> | undefined

function loadPdfjs(): Promise<Pdfjs> {
  return (pdfjs ??= (async () => {
    // With the worker module on globalThis, pdf.js runs it in-process instead of loading
    // pdf.worker.mjs from disk, so nothing has to be located after bundling.
    const worker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs')
    ;(globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = worker
    // On load pdf.js warns that the optional canvas package (only needed for rendering) is missing.
    const warn = console.warn
    console.warn = (...args: unknown[]) => {
      if (!/^Warning: Cannot (load "@napi-rs\/canvas"|polyfill)/.test(String(args[0]))) warn(...args)
    }
    try {
      return await import('pdfjs-dist/legacy/build/pdf.mjs')
    } finally {
      console.warn = warn
    }
  })())
}

export async function pdfToBlocks(data: Uint8Array): Promise<{ blocks: Block[]; pages: number }> {
  const { getDocument } = await loadPdfjs()
  // fontExtraProperties exposes font names, the only reliable weight signal for embedded subsets.
  const task = getDocument({ data, verbosity: 0, useSystemFonts: false, fontExtraProperties: true })
  try {
    const doc = await task.promise
    const pages: Line[][] = []
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n)
      const items = (await page.getTextContent()).items.filter((i): i is Item => 'str' in i)
      const bold = new Set<string>()
      if (items.length) {
        // Weight is only known once fonts are loaded, which the operator list does.
        await page.getOperatorList()
        for (const id of new Set(items.map((i) => i.fontName))) {
          const font = (page.commonObjs.has(id) ? page.commonObjs.get(id) : {}) as { name?: string; bold?: boolean; black?: boolean }
          if (font.bold || font.black || /bold|black|heavy|semibold|demi/i.test(font.name ?? '')) bold.add(id)
        }
      }
      pages.push(buildLines(items, n, bold))
      page.cleanup()
    }
    stripRunningLines(pages)
    return { blocks: classify(paragraphs(pages.flatMap(orderColumns))), pages: doc.numPages }
  } finally {
    await task.destroy()
  }
}

/** Groups text runs into lines (in content-stream order) and sorts them top-to-bottom, left-to-right. */
function buildLines(items: Item[], page: number, boldFonts: Set<string>): Line[] {
  const lines: (Line & { runs: Map<string, number> })[] = []
  let cur: (typeof lines)[number] | null = null
  let eol = false
  for (const it of items) {
    const [a, b, c, d, x, y] = it.transform
    // Rotated text is almost always margin furniture (arXiv stamps, sidebars).
    if (Math.abs(b) > Math.abs(a) * 0.1 || a <= 0) continue
    const size = Math.round((Math.hypot(c, d) || a) * 10) / 10
    if (!it.str.trim()) {
      if (cur && !eol) cur.text += ' '
      eol ||= it.hasEOL
      continue
    }
    const tol = 0.5 * Math.max(size, cur?.size ?? 0)
    if (!cur || eol || Math.abs(y - cur.y) > tol || x < cur.x1 - tol || x - cur.x1 > 1.5 * size) {
      cur = { page, col: 0, x0: x, x1: x, y, size, bold: false, text: '', runs: new Map() }
      lines.push(cur)
    } else if (x - cur.x1 > 0.15 * size) {
      cur.text += ' '
    }
    cur.text += it.str
    cur.x1 = Math.max(cur.x1, x + it.width)
    const run = `${size}|${boldFonts.has(it.fontName) ? 1 : 0}`
    cur.runs.set(run, (cur.runs.get(run) ?? 0) + it.str.length)
    eol = it.hasEOL
  }
  for (const l of lines) {
    const [size, bold] = [...l.runs].reduce((best, r) => (r[1] > best[1] ? r : best))[0].split('|')
    l.size = Number(size)
    l.bold = bold === '1'
    l.text = l.text.replace(/\s+/g, ' ').trim()
  }
  lines.sort((p, q) => q.y - p.y)
  // Rows with a tolerance (sub/superscripts), then left to right within a row.
  const rows: Line[][] = []
  for (const l of lines) {
    const row = rows.at(-1)
    if (row && row[0].y - l.y < 0.5 * Math.max(row[0].size, l.size)) row.push(l)
    else rows.push([l])
  }
  return rows.flatMap((r) => r.sort((p, q) => p.x0 - q.x0)).filter((l) => l.text)
}

const norm = (s: string) => s.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ')
const PAGE_NUMBER = /^[-–—\s]*(page\s*)?(\d{1,4}|[ivxlc]{1,6})(\s*(of|\/)\s*\d{1,4})?[-–—\s]*$/i

/** Drops running headers/footers (same text at the same height on many pages) and bare page numbers. */
function stripRunningLines(pages: Line[][]): void {
  const edge = (lines: Line[], k: number) => [...new Set([...lines.slice(0, k), ...lines.slice(-k)])]
  const seen = new Map<string, number[]>()
  for (const lines of pages)
    for (const l of edge(lines, 3)) {
      const ys = seen.get(norm(l.text))
      if (ys) ys.push(l.y)
      else seen.set(norm(l.text), [l.y])
    }
  const minRepeats = Math.max(2, Math.ceil(pages.length * 0.4))
  const repeated = (l: Line) => seen.get(norm(l.text))!.filter((y) => Math.abs(y - l.y) < 3).length >= minRepeats
  for (const [i, lines] of pages.entries()) {
    const drop = new Set(edge(lines, 3).filter(repeated))
    for (const l of edge(lines, 2)) if (PAGE_NUMBER.test(l.text)) drop.add(l)
    pages[i] = lines.filter((l) => !drop.has(l))
  }
}

/** Reorders a simple two-column page column by column, keeping full-width lines (titles) in place. */
function orderColumns(lines: Line[]): Line[] {
  if (lines.length < 6) return lines
  const mid = (Math.min(...lines.map((l) => l.x0)) + Math.max(...lines.map((l) => l.x1))) / 2
  for (const l of lines) l.col = l.x1 < mid ? 1 : l.x0 > mid ? 2 : 0
  const count = (c: number) => lines.filter((l) => l.col === c).length
  if (count(1) < 3 || count(2) < 3 || count(1) + count(2) < 0.6 * lines.length) {
    for (const l of lines) l.col = 0
    return lines
  }
  const out: Line[] = []
  let band: Line[] = []
  const flush = () => {
    out.push(...band.filter((l) => l.col === 1), ...band.filter((l) => l.col === 2))
    band = []
  }
  for (const l of lines) {
    if (l.col) band.push(l)
    else (flush(), out.push(l))
  }
  flush()
  return out
}

const TERMINAL = /[.!?:;…"”’)\]]$/
// U+F0B7 / U+F0A7 are the Symbol / Wingdings bullets Word writes into PDFs.
const PUA_BULLET = /^[\uf0b7\uf0a7]\s+/
const isListLine = (s: string) => LIST_MARKER.test(s) || PUA_BULLET.test(s)
/** A bullet glyph rather than an enumeration ("1.", "a)"), which stays in the text. */
const isGlyphBullet = (s: string) => isListLine(s) && !ENUM_MARKER.test(s)

function paragraphs(lines: Line[]): Para[] {
  const key = (l: Line) => `${l.page}:${l.col}`
  const groups = new Map<string, Line[]>()
  for (const l of lines) groups.get(key(l))?.push(l) ?? groups.set(key(l), [l])
  const flows = new Map<string, { margin: number; right: number }>()
  for (const [k, same] of groups) {
    const xs = new Map<number, number>()
    for (const m of same) xs.set(Math.round(m.x0), (xs.get(Math.round(m.x0)) ?? 0) + 1)
    const margin = [...xs].reduce((best, e) => (e[1] > best[1] || (e[1] === best[1] && e[0] < best[0]) ? e : best))[0]
    flows.set(k, { margin, right: same.reduce((r, m) => Math.max(r, m.x1), -Infinity) })
  }
  const flow = (l: Line) => flows.get(key(l))!
  const indented = (l: Line) => l.x0 - flow(l).margin > 0.8 * l.size
  // A line that stops short of the margin by more than the next line's first word was ended on purpose.
  const endedEarly = (prev: Line, next: Line) => {
    const word = next.text.split(' ')[0]
    const wordWidth = ((next.x1 - next.x0) / next.text.length) * (word.length + 1)
    return flow(prev).right - prev.x1 > wordWidth * 1.2 + prev.size
  }

  const gaps: number[] = []
  for (let i = 1; i < lines.length; i++) {
    const [p, l] = [lines[i - 1], lines[i]]
    const gap = p.y - l.y
    if (key(p) === key(l) && gap > 0 && gap < 3 * l.size && p.size === l.size) gaps.push(gap)
  }
  gaps.sort((p, q) => p - q)
  const lineGap = gaps.length ? gaps[gaps.length >> 1] : Infinity

  const out: Para[] = []
  let para: Para | null = null
  for (const [i, l] of lines.entries()) {
    const p = lines[i - 1]
    const gap = p ? p.y - l.y : 0
    if (para && key(p) === key(l) && Math.abs(gap) < 0.5 * l.size) {
      para.text += ' ' + l.text
      continue
    }
    const brk =
      !para ||
      isListLine(l.text) ||
      p.bold !== l.bold ||
      Math.abs(p.size - l.size) > 0.15 * Math.max(p.size, l.size) ||
      (TERMINAL.test(p.text) && endedEarly(p, l)) ||
      (indented(l) && !indented(p) && (TERMINAL.test(p.text) || endedEarly(p, l))) ||
      (key(p) === key(l) && (gap < 0 || gap > lineGap * 1.3))
    if (brk) {
      para = { page: l.page, size: l.size, bold: l.bold, text: l.text, lines: 1, firstIndented: indented(l), allIndented: indented(l) }
      out.push(para)
    } else {
      para!.text = join(para!.text, l.text)
      para!.lines++
      para!.allIndented &&= indented(l)
    }
  }
  const words = new Set(out.flatMap((p) => p.text.toLowerCase().match(/[\p{L}\p{M}'’-]+/gu) ?? []))
  for (const p of out) p.text = resolveHyphens(p.text, words).replace(/\u00ad/g, '').replace(/\s+/g, ' ').trim()
  return out.filter((p) => p.text)
}

/** Joins two wrapped lines; a hyphen before a lowercase continuation is marked with U+0000 for resolveHyphens. */
function join(text: string, next: string): string {
  if (text.endsWith('\u00ad')) return text.slice(0, -1) + next
  if (/\p{L}[-‐]$/u.test(text)) return /^\p{Ll}/u.test(next) ? text.slice(0, -1) + '\u0000' + next : text + next
  if (/\S[—–/]$/.test(text)) return text + next
  return text + ' ' + next
}

const WORD_CHAR = /[\p{L}\p{M}'’-]/u
const CONNECTOR = /-(of|the|in|to|and|or|for|by|on|at|a|de|la)$/i

/** Line-break hyphens are dropped unless the document spells the word with a hyphen elsewhere,
 *  or the break follows a connector inside a compound ("state-of-the-art"). */
function resolveHyphens(text: string, words: Set<string>): string {
  const parts = text.split('\u0000')
  for (let i = 1; i < parts.length; i++) {
    const left = parts[i - 1]
    let start = left.length
    while (start > 0 && WORD_CHAR.test(left[start - 1])) start--
    const a = left.slice(start)
    const b = /^[\p{L}\p{M}]*/u.exec(parts[i])![0]
    const [h, w] = [`${a}-${b}`.toLowerCase(), `${a}${b}`.toLowerCase()]
    if (CONNECTOR.test(a) || (words.has(h) && !words.has(w))) parts[i] = '-' + parts[i]
  }
  return parts.join('')
}

/** Font size relative to the body text decides title / heading / subheading. */
function classify(paras: Para[]): Block[] {
  const chars = new Map<number, number>()
  for (const p of paras) chars.set(p.size, (chars.get(p.size) ?? 0) + p.text.length)
  const body = [...chars].reduce((best, e) => (e[1] > best[1] ? e : best), [0, 0])[0]
  // Numbered section titles ("1. Introduction") are headings when set large or bold, so size and
  // weight are tested before list markers; only glyph bullets rule them out.
  const large = (p: Para) => p.size >= body * 1.15 && p.text.length <= 200 && !isGlyphBullet(p.text)
  const first = paras.find(large)
  const maxSize = (keep: (p: Para) => boolean) => paras.reduce((m, p) => (keep(p) ? Math.max(m, p.size) : m), -Infinity)
  const title = first?.page === 1 && first.size === maxSize(large) ? first : null
  const heading = maxSize((p) => large(p) && p !== title)
  // Without first-line indents in the document, an indented block is a list item (bullets drawn as
  // graphics leave no glyph) when it has indented neighbours, otherwise a quote.
  const firstLineStyle = paras.some((p) => p.lines > 1 && p.firstIndented && !p.allIndented)
  const block = (p?: Para) => !!p && p.allIndented && !firstLineStyle
  return paras.map((p, i) => {
    let kind: BlockKind = 'paragraph'
    if (p === title) kind = 'title'
    else if (large(p)) kind = p.size === heading ? 'heading' : 'subheading'
    else if (p.bold && p.text.length <= 120 && !/[.!?…]$/.test(p.text) && !isGlyphBullet(p.text)) kind = 'subheading'
    else if (isListLine(p.text) || (block(p) && (block(paras[i - 1]) || block(paras[i + 1])))) kind = 'list-item'
    else if (block(p) && p.lines > 1) kind = 'quote'
    const glyph = kind === 'list-item' && isGlyphBullet(p.text)
    return { kind, text: glyph ? p.text.replace(PUA_BULLET, '').replace(LIST_MARKER, '') : p.text }
  })
}
