// Mechanical fidelity checks on rewriter output: unwrap, re-align to the source blocks, then reject anything that
// lost structure, facts or length, leaked prompt text, looped, or broke a preset limit.
import { LIST_MARKER } from '../../shared/blocks.ts'
import type { Block } from '@shared/types'
import { tweetLength, type PresetRule } from './presets.ts'
import { contentKeys, overlap, splitSentences, words } from './text.ts'

const END_TOKENS = /(?:\s*(?:<\|(?:im_end|eot_id|end|endoftext)\|>|<\/s>|<end_of_turn>))+\s*$/
const PREAMBLE =
  /^\**(?:here(?:'s| is| are)|sure|certainly|of course|okay|ok|below is|the rewrite|rewritten|revised|rewrite|işte|İşte|tabii|Tabii|elbette|Elbette)\b[^\n]{0,140}:\**\s*$/iu
const POSTAMBLE = /^(?:let me know|i hope|hope this|feel free|note:|i (?:kept|preserved|have|made|changed|tried)|this (?:rewrite|version))/i
const QUOTE_PAIRS: [string, string][] = [['"', '"'], ['“', '”'], ['«', '»']]
/** Below this share of a source block's words a chatter-looking line is taken as the model's, not the writer's. */
const OWN_WORDS = 0.5

const blankSplit = (t: string) => t.split(/\n[^\S\n]*\n/).filter((p) => p.trim())

/** Strips wrappers a rewriter commonly adds around the rewrite. A preamble or closing line is only dropped when it
 *  does not echo the source's first or last block, so drafts that open with "Here are…:" or end "Let me know…" survive. */
export function cleanOutput(raw: string, source: string[]): string {
  const src = source.join('\n\n')
  let t = raw.replace(/\r\n?/g, '\n').replace(END_TOKENS, '').trim()
  const tagged = /<rewrite>\s*([\s\S]*?)\s*(?:<\/rewrite>|$)/i.exec(t)
  if (tagged) t = tagged[1]
  const fenced = /^```[\w-]*\n([\s\S]*?)\n```$/.exec(t)
  if (fenced && !src.includes('```')) t = fenced[1]
  const [first, ...rest] = t.split('\n')
  if (rest.length && PREAMBLE.test(first.trim()) && overlap(first, source[0] ?? '') < OWN_WORDS) {
    const ownPart = !rest[0].trim()
    if (!ownPart || blankSplit(t).length > source.length) t = rest.join('\n').trim()
  }
  const parts = blankSplit(t)
  const last = parts[parts.length - 1] ?? ''
  if (parts.length > source.length && POSTAMBLE.test(last.trim()) && overlap(last, source[source.length - 1] ?? '') < OWN_WORDS)
    t = parts.slice(0, -1).join('\n\n').trim()
  for (const [open, close] of QUOTE_PAIRS)
    if (t.length > 2 && t.startsWith(open) && t.endsWith(close) && !src.trimStart().startsWith(open))
      t = t.slice(open.length, -close.length).trim()
  return t
}

const norm = (s: string) => s.normalize('NFC').replace(/^[#*_\s]+|[\s:*_]+$/g, '').replace(/\s+/g, ' ').trim()

export interface Aligned {
  texts?: string[]
  reason?: string
  /** False when a heading was sent for context and did not come back verbatim. */
  headingKept: boolean
}

/** Splits a part before every line that starts with a list marker. */
function splitItems(p: string): string[] {
  const out: string[] = []
  for (const line of p.split('\n')) {
    if (out.length && !LIST_MARKER.test(line)) out[out.length - 1] += '\n' + line
    else out.push(line)
  }
  return out.map((x) => x.trim())
}

/** Maps cleaned output back onto the source blocks: blank-line split first, then list-marker lines as a fallback. */
export function align(text: string, source: Block[], heading?: string): Aligned {
  let parts = blankSplit(text).map((p) => p.trim())
  let headingKept = true
  if (heading !== undefined) {
    const [first = ''] = parts
    const firstLine = first.split('\n')[0]
    if (norm(first) === norm(heading)) parts.shift()
    else if (norm(firstLine) === norm(heading)) parts[0] = first.slice(firstLine.length).trim()
    else {
      headingKept = false
      const hw = new Set(words(heading))
      const mostlyHeading = (s: string) => {
        const fw = words(s)
        return fw.length > 0 && fw.filter((w) => hw.has(w)).length * 2 >= fw.length
      }
      // One extra leading part is the reworded heading only if it is mostly the heading's words; otherwise the model
      // split a paragraph, and dropping the part would lose a sentence.
      if (parts.length === source.length + 1) {
        if (!mostlyHeading(first)) return { reason: 'heading reworded', headingKept }
        parts.shift()
      } else if (first.split('\n').length === (source[0]?.text.split('\n').length ?? 0) + 1 && mostlyHeading(firstLine)) {
        // The reworded heading came back on its own line at the top of the first block (no blank line after it): it
        // must not slip into the body, where a blog post would show its title twice. A paragraph often opens with its
        // heading's words, though: when the line, and not the text under it, carries the source's first sentence, it is
        // that sentence, and dropping it would lose it.
        const below = first.slice(firstLine.length).trim()
        const [opening = ''] = splitSentences(source[0].text)
        if (overlap(opening, firstLine) > overlap(opening, below)) return { reason: 'heading reworded', headingKept }
        parts[0] = below
      }
    }
  }
  if (parts.length !== source.length) {
    const finer = parts.flatMap(splitItems)
    if (finer.length === source.length) parts = finer
  }
  if (parts.length !== source.length) return { reason: `${parts.length} blocks, expected ${source.length}`, headingKept }
  return { texts: parts.map((p, i) => unrender(p, source[i])), headingKept }
}

/** Removes the list marker or quote prefix the draft added to a block. */
export function unrender(p: string, b: Block): string {
  if (b.kind === 'quote') return p.replace(/^>[^\S\n]?/gm, '')
  if (b.kind === 'list-item' && !LIST_MARKER.test(b.text)) return p.replace(LIST_MARKER, '')
  return p
}

const URL = /\bhttps?:\/\/[^\s<>"'()[\]]+|\bwww\.[^\s<>"'()[\]]+/giu
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu
const MENTION = /(?<![\p{L}\p{N}_.@])@[\p{L}\p{N}_]+/gu
const HASHTAG = /(?<![\p{L}\p{N}_&#])#[\p{L}\p{N}_]+/gu
const NUMBER = /\p{Nd}+(?:[.,:/]\p{Nd}+)*/gu
const QUOTED = /"([^"\n]{1,200})"|“([^”\n]{1,200})”|«([^»\n]{1,200})»|„([^“”\n]{1,200})[“”]/gu
const PLACEHOLDER = /\{\{?[^{}\n]{1,40}\}\}?|\[[^[\]\n]{1,40}\]|<[A-Z][A-Z0-9_ ]{0,30}>/gu
const LEAK = /<\|[^|>\n]{1,30}\|>|<\/?(?:draft|rewrite)\b|^\s*(?:system|assistant|user)\s*:|rewrite the following draft|output only the rewrite/imu
const EMOJI = /\p{Extended_Pictographic}/gu
const FIRST_PERSON = /\b(?:I|me|my|mine|myself)\b/g

const trimUrl = (u: string) => u.replace(/[.,;:!?]+$/, '')
const all = (re: RegExp, s: string, pick: (m: RegExpMatchArray) => string = (m) => m[0]) => [...s.matchAll(re)].map(pick)
const count = (re: RegExp, s: string) => s.match(re)?.length ?? 0

/** Facts that must survive a rewrite verbatim. */
export function protectedTokens(s: string): string[] {
  const tokens = [
    ...all(URL, s).map(trimUrl),
    ...all(EMAIL, s),
    ...all(MENTION, s),
    ...all(HASHTAG, s),
    ...all(QUOTED, s, (m) => m[1] ?? m[2] ?? m[3] ?? m[4]),
    ...all(PLACEHOLDER, s)
  ]
  return [...new Set(tokens)]
}

const hasNumber = (s: string, n: string) => new RegExp(`(?<!\\p{Nd})${n.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?!\\p{Nd})`, 'u').test(s)

/** Highest count of any repeated four-word sequence. */
function maxRepeat(s: string): number {
  const w = words(s)
  const seen = new Map<string, number>()
  let max = 0
  for (let i = 0; i + 4 <= w.length; i++) {
    const k = w.slice(i, i + 4).join(' ')
    const n = (seen.get(k) ?? 0) + 1
    seen.set(k, n)
    if (n > max) max = n
  }
  return max
}

const LOOP = /(.{2,30}?)\1{5,}/su
/** Per-block checks need this much source to mean anything. */
const MIN_RATIO_CHARS = 40
const MIN_CONTENT_WORDS = 6
/** Share of a block's content words a rewrite must keep. Measured on hand-written deslops (English and Turkish):
 *  light ones keep 0.4–0.6, heavy ones that swap stock vocabulary keep 0.2–0.3, so 0.35 would reject good work.
 *  Off-topic output (an obeyed "write a poem", content moved from another block) keeps 0–0.11. An on-topic answer
 *  to a question can keep 0.25, which is what the question check is for. */
const MIN_OVERLAP = 0.15
const QUESTION = /[?？؟]/

interface Fault {
  reason: string
  /** The block to blame, when the fault can be pinned on one that is not `locked`. */
  block: number | null
}

/** The first check a rewrite fails. Document-wide faults are pinned on a block outside `locked` where one explains them. */
function fault(source: string[], out: string[], rule: PresetRule, locked: ReadonlySet<number> = new Set()): Fault | null {
  if (out.length !== source.length) return { reason: `${out.length} blocks, expected ${source.length}`, block: null }
  const open = source.map((_, i) => i).filter((i) => !locked.has(i))
  const pin = (test: (s: string, o: string, i: number) => boolean): number | null => open.find((i) => test(source[i], out[i], i)) ?? null
  const empty = out.findIndex((t) => !t.trim())
  if (empty >= 0) return { reason: 'empty block', block: empty }
  const src = source.join('\n\n')
  const dst = out.join('\n\n')
  const ratio = dst.length / Math.max(1, src.length)
  if (ratio < 0.6 || ratio > 1.6) {
    // The block that is furthest off in the same direction.
    const by = (i: number) => (out[i].length / Math.max(1, source[i].length)) * (ratio < 1 ? 1 : -1)
    const worst = open.filter((i) => out[i] !== source[i]).sort((a, b) => by(a) - by(b))[0]
    return { reason: `length ratio ${ratio.toFixed(2)}`, block: worst ?? null }
  }
  for (const [i, s] of source.entries()) {
    const r = out[i].length / s.length
    if (s.length >= MIN_RATIO_CHARS && (r < 0.4 || r > 2.5)) return { reason: `block ${i + 1} length ratio ${r.toFixed(2)}`, block: i }
    // Catches answers, obeyed injected instructions and content moved between blocks.
    if (contentKeys(s).size >= MIN_CONTENT_WORDS && overlap(s, out[i]) < MIN_OVERLAP) return { reason: `block ${i + 1} lost its content`, block: i }
    if (QUESTION.test(s) && !QUESTION.test(out[i])) return { reason: `block ${i + 1} no longer asks its question`, block: i }
  }
  if (LEAK.test(dst) && !LEAK.test(src)) return { reason: 'prompt text in output', block: pin((s, o) => LEAK.test(o) && !LEAK.test(s)) }
  for (const t of protectedTokens(src)) if (!dst.includes(t)) return { reason: `missing "${t}"`, block: pin((s, o) => s.includes(t) && !o.includes(t)) }
  for (const n of new Set(all(NUMBER, src)))
    if (!hasNumber(dst, n)) return { reason: `missing "${n}"`, block: pin((s, o) => hasNumber(s, n) && !hasNumber(o, n)) }
  const known = new Set(protectedTokens(src))
  const added = [...all(URL, dst).map(trimUrl), ...all(MENTION, dst), ...all(HASHTAG, dst)].find((t) => !known.has(t))
  if (added) return { reason: `added "${added}"`, block: pin((_, o) => o.includes(added)) }
  if (maxRepeat(dst) >= 3 && maxRepeat(dst) > maxRepeat(src)) return { reason: 'repetition', block: pin((s, o) => maxRepeat(o) >= 3 && maxRepeat(o) > maxRepeat(s)) }
  if (LOOP.test(dst) && !LOOP.test(src)) return { reason: 'repetition', block: pin((s, o) => LOOP.test(o) && !LOOP.test(s)) }
  if (rule.maxBlockChars) {
    const max = rule.maxBlockChars
    const over = out.findIndex((t, i) => tweetLength(t) > Math.max(max, tweetLength(source[i])))
    if (over >= 0) return { reason: `block ${over + 1} over ${max} characters`, block: over }
  }
  if (rule.noNewEmoji && count(EMOJI, dst) > count(EMOJI, src)) return { reason: 'added emoji', block: pin((s, o) => count(EMOJI, o) > count(EMOJI, s)) }
  if (rule.noFirstPerson && count(FIRST_PERSON, dst) > count(FIRST_PERSON, src))
    return { reason: 'first person', block: pin((s, o) => count(FIRST_PERSON, o) > count(FIRST_PERSON, s)) }
  return null
}

/** Returns why a rewrite must be rejected, or null when it passes every check. */
export function validate(source: string[], out: string[], rule: PresetRule): string | null {
  return fault(source, out, rule)?.reason ?? null
}

/** How much more of `a`'s content `after` holds than `before` did; high when content moved in from the block `a`. */
const absorbed = (a: string, before: string, after: string): number => overlap(a, after) - overlap(a, before)
/** Measured on 160 neighbouring paragraphs of real rewrites: at most 0.15, and 0.1 or less for 95% of them. A sentence
 *  carried over from the neighbour measured 0.7 and up. */
const MAX_ABSORBED = 0.25

/**
 * The usable part of a rewrite of several blocks. A block that fails a check goes back to `fallback` (the text the
 * rewrite would replace) and the rest is checked again, so one bad paragraph does not discard the good ones.
 * Returns `out` itself when all of it passes, and null when nothing new survives or a block that went back had
 * traded content with one that stayed (keeping half of a move would repeat or lose that content).
 */
export function salvage(source: string[], out: string[], fallback: string[], rule: PresetRule): string[] | null {
  const mix = [...out]
  const back = new Set<number>()
  for (let f = fault(source, mix, rule, back); f; f = fault(source, mix, rule, back)) {
    if (f.block === null || back.has(f.block)) return null
    mix[f.block] = fallback[f.block]
    back.add(f.block)
  }
  const kept = mix.map((_, i) => i).filter((i) => !back.has(i) && mix[i] !== fallback[i])
  if (!kept.length) return null
  for (const r of back)
    for (const k of kept)
      if (absorbed(source[r], source[k], mix[k]) >= MAX_ABSORBED || absorbed(source[k], source[r], out[r]) >= MAX_ABSORBED) return null
  return back.size ? mix : out
}
