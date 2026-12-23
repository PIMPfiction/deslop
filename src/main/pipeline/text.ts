// Unicode-aware text helpers (Turkish dotted/dotless i, curly apostrophes, non-Latin scripts).
import { countWords } from '../../shared/blocks.ts'

const WORD = /[\p{L}\p{M}\p{N}]+(?:['’.\-][\p{L}\p{M}\p{N}]+)*/gu
const SENTENCES = new Intl.Segmenter(undefined, { granularity: 'sentence' })

/** Lower case that treats Turkish İ/ı like I/i, so a case change never makes two words differ. */
const fold = (w: string) => w.toLowerCase().replace(/\u0307/g, '').replace(/ı/g, 'i')

export const words = (s: string): string[] => (s.match(WORD) ?? []).map(fold)

/** Keys of the words with four or more letters, cut to five characters so most inflection (Turkish suffixes,
 *  English -ed/-ing/-s) still matches. */
export const contentKeys = (s: string): Set<string> =>
  new Set(words(s).filter((w) => (w.match(/\p{L}/gu)?.length ?? 0) >= 4).map((w) => w.slice(0, 5)))

/** Share of `a`'s content keys that also occur in `b` (0 when `a` has none). */
export function overlap(a: string, b: string): number {
  const ka = contentKeys(a)
  if (!ka.size) return 0
  const kb = contentKeys(b)
  let n = 0
  for (const k of ka) if (kb.has(k)) n++
  return n / ka.size
}

/** Sentence pieces that concatenate back to the input exactly. */
export const splitSentences = (s: string): string[] => Array.from(SENTENCES.segment(s), (x) => x.segment)

/** A deliberately high guess at the detector's token count: ASCII letters and spaces at three per token, everything
 *  else (digits, punctuation, non-ASCII letters) at one each. Good enough to skip a tokenizer round trip when short. */
export function estimateTokens(s: string): number {
  let plain = 0
  let other = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 32) plain++
    else if (c < 0xdc00 || c > 0xdfff) other++ // count a surrogate pair once
  }
  return other + Math.ceil(plain / 3)
}

/** Splits text into chunks of whole sentences, each at most `max` words (a longer sentence stays whole). */
export function chunkSentences(text: string, max: number): string[] {
  const out: string[] = []
  let cur = ''
  for (const s of splitSentences(text)) {
    if (cur && countWords(cur) + countWords(s) > max) {
      out.push(cur.trim())
      cur = ''
    }
    cur += s
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}
