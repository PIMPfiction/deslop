// Recovers structure (title / headings / body / meta) from plain text so only prose gets scored and rewritten.
// Runs on the main process: every regex here must stay linear on long lines and whitespace runs.
import type { Block, BlockKind, PresetId } from '@shared/types'
import { ENUM_MARKER, LIST_MARKER } from '../../shared/blocks.ts'

type Tags = (BlockKind | undefined)[]

const MD_HEADING = /^(#{1,6})\s+(.*)$/
const FENCE = /^\s*(```|~~~)/
const TERMINAL = /[.!?…,;]$/
const TAG_TOKEN = /^(?:[#@][\p{L}\p{N}_]+|https?:\/\/\S+|www\.\S+)$/u
const GREETING =
  /^(hi|hello|hey|dear|good (morning|afternoon|evening)|greetings|to whom it may concern|merhaba|selam|sayın|değerli|sevgili|hallo|bonjour|hola|ciao)\b[^.?!\n]{0,40}[,:!]?$/iu
const SIGN_OFF =
  /^(best|best regards|best wishes|kind regards|warm regards|warmest regards|regards|cheers|thanks|thank you|many thanks|thanks again|sincerely|yours|yours sincerely|yours truly|yours faithfully|all the best|talk soon|respectfully|saygılarımla|saygılar|teşekkürler|teşekkür ederim|iyi çalışmalar|sevgiler|selamlar)[,.!]?$/iu
const MAIL_HEADER = /^(to|from|cc|bcc|date|sent|reply-to|kime|kimden|bilgi|tarih|gönderildi):\s/iu
const SUBJECT = /^(subject|konu|re|fwd?):\s/iu
const QUOTED_REPLY = /^(on .{3,120} wrote:|.{3,120} (tarihinde|şunu) yazdı:|-{2,}\s*original message\s*-{2,}|-{2,}\s*forwarded message\s*-{2,})$/iu
const CV_SECTIONS = new Set(
  [
    'summary', 'profile', 'professional summary', 'about', 'about me', 'objective', 'experience', 'work experience',
    'professional experience', 'employment', 'employment history', 'work history', 'education', 'skills',
    'technical skills', 'core skills', 'key skills', 'competencies', 'projects', 'certifications', 'certificates',
    'licenses', 'languages', 'publications', 'awards', 'honors', 'achievements', 'volunteering', 'volunteer experience',
    'interests', 'hobbies', 'references', 'contact', 'courses', 'training', 'activities', 'leadership',
    'özet', 'profil', 'hakkımda', 'deneyim', 'iş deneyimi', 'tecrübe', 'eğitim', 'yetenekler', 'beceriler',
    'projeler', 'sertifikalar', 'diller', 'yabancı diller', 'yayınlar', 'ödüller', 'referanslar', 'iletişim',
    'ilgi alanları', 'hobiler', 'kurslar'
  ]
)
const EMAIL = /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/
const WEB = /^(https?:\/\/|www\.)|(^|\.)(linkedin|github)\.com(\/|$)/i
const PHONE = /\+?\(?\d[\d ().-]{7,}\d/g
const DATE_RANGE =
  /\b(19|20)\d{2}\b|\b(present|current|now|today|halen|günümüz|devam ediyor)\b|\b\d{1,2}\/\d{2,4}\b/iu

/** Hashtags, mentions and links only. */
const tagsOnly = (s: string) => {
  const tokens = s.split(/[\s,·|]+/).filter(Boolean)
  return tokens.length > 0 && tokens.every((t) => TAG_TOKEN.test(t))
}
const isBullet = (s: string) => LIST_MARKER.test(s)
/** Drops a bullet glyph; enumerations ("1.", "a)") stay in the text. */
const stripBullet = (s: string) => (ENUM_MARKER.test(s) ? s : s.replace(LIST_MARKER, ''))
/** An email address, a web/profile link or a phone number (9+ digits, not a "2019 - 2022" range). */
const isContact = (s: string) =>
  s.length <= 160 &&
  (s.split(/[\s,;|·•<>()]+/).some((t) => t.length <= 100 && (EMAIL.test(t.replace(/[.:]$/, '')) || WEB.test(t))) ||
    [...s.matchAll(PHONE)].some((m) => m[0].replace(/\D/g, '').length >= 9))
const isCaps = (s: string) => !/\p{Ll}/u.test(s) && (s.match(/\p{Lu}/gu)?.length ?? 0) >= 2
const isGreeting = (s: string) => GREETING.test(s) || (s.length <= 40 && s.endsWith(',') && s.split(' ').length <= 4)
const headingLike = (s: string) =>
  s.length >= 2 && s.length <= 80 && /\p{L}/u.test(s) && !isBullet(s) && (!TERMINAL.test(s) || isCaps(s))
const wordCount = (s: string) => s.split(/\s+/).length
/** Dialogue and quotations open with a quote mark or a dash; titles and headings do not. */
const QUOTE_OPEN = /^["'“‘«„‹\-–—]/
/** The end of a sentence, with its full stop inside a closing quote or bracket, or in a script with its own. */
const SENTENCE_END = /[.!?…,;。！？｡।؟۔]["'”’»)\]」』）]*$/
/** Longest opening line taken as a title when it ends without punctuation (SEO titles run long). */
const TITLE_MAX_CHARS = 150
const TITLE_MAX_WORDS = 25
/**
 * The opening line of a blog post, essay or text: a title there may end in ? or ! within the usual heading size (two
 * words or more, three for an exclamation, so "Wow!" or "Good news!" stay body text), or run longer than a heading
 * when it ends without punctuation. A line ending in "." stays a sentence; one ending in ":" introduces what follows.
 */
const titleLike = (s: string) => {
  if (s.length < 2 || !/\p{L}/u.test(s) || isBullet(s) || isGreeting(s) || SIGN_OFF.test(s) || QUOTE_OPEN.test(s)) return false
  const n = wordCount(s)
  if (/[?!]$/.test(s)) return s.length <= 80 && n <= 12 && n >= (s.endsWith('!') ? 3 : 2)
  return s.length <= TITLE_MAX_CHARS && !SENTENCE_END.test(s) && !s.endsWith(':') && n <= TITLE_MAX_WORDS
}
/** A section heading phrased as a question, standing alone between body blocks. */
const questionLike = (s: string) =>
  s.length <= 80 && wordCount(s) <= 12 && !s.includes('\n') && s.endsWith('?') && /\p{L}/u.test(s) && !isBullet(s) && !QUOTE_OPEN.test(s)
const asks = (b: Block | undefined) => b?.kind === 'paragraph' && questionLike(b.text)
const headlineLike = (s: string) => s.length <= 60 && !isContact(s) && !/[.!?,;|·]/.test(s) && !CV_SECTIONS.has(s.toLocaleLowerCase())
/** What gets scored and rewritten; a text without any of it cannot be analysed. */
const isBody = (b: Block) => b.kind === 'paragraph' || b.kind === 'list-item' || b.kind === 'quote'
const signOffFrom = (lines: string[], end: number): number => {
  let seen = 0
  for (let i = end - 1; i >= 0 && seen < 8; i--) {
    const l = lines[i].trim()
    if (!l) continue
    seen++
    if (SIGN_OFF.test(l) || /^--\s*$/.test(l)) return i
  }
  return -1
}

export function parseBlocks(text: string, preset: PresetId): Block[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (preset === 'tweet') return tweets(lines)
  const tags: Tags = PRESET_TAGS[preset]?.(lines) ?? []
  // Short untagged lines in a CV are employers and roles; LinkedIn's punchy one-liners are body text.
  const blocks = build(lines, tags, preset === 'linkedin' ? null : preset === 'cv' ? 'subheading' : 'heading', GENERIC.has(preset))
  const [first, second] = blocks
  const start = lines[firstLine(lines)] ?? ''
  if (preset === 'linkedin') {
    if (second && first.kind === 'paragraph' && !first.text.includes('\n') && first.text.length <= 80) first.kind = 'title'
  } else if (first?.kind === 'heading' && !tags[firstLine(lines)] && !start.trim().startsWith('#') && GENERIC.has(preset)) {
    first.kind = 'title'
  }
  return blocks
}

const GENERIC = new Set<PresetId>(['general', 'essay', 'blog'])

const firstLine = (lines: string[]) => lines.findIndex((l) => l.trim())

/** Line-level kinds forced by a preset; untagged lines go through the generic rules. */
const PRESET_TAGS: Partial<Record<PresetId, (lines: string[]) => Tags>> = {
  email(lines) {
    const tags: Tags = []
    let i = firstLine(lines)
    if (i < 0) return tags
    for (; i < lines.length && (MAIL_HEADER.test(lines[i]) || SUBJECT.test(lines[i])); i++)
      tags[i] = SUBJECT.test(lines[i]) ? 'title' : 'meta'
    while (i < lines.length && !lines[i].trim()) i++
    if (i < lines.length && isGreeting(lines[i].trim())) tags[i] = 'meta'
    const reply = lines.findIndex((l, j) => j > i && (QUOTED_REPLY.test(l.trim()) || /^\s*>/.test(l)))
    const end = reply < 0 ? lines.length : reply
    for (let j = end; j < lines.length; j++) tags[j] = 'meta'
    const sign = signOffFrom(lines, end)
    if (sign > i) for (let j = sign; j < end; j++) tags[j] = 'meta'
    return tags
  },
  'cover-letter'(lines) {
    const tags: Tags = []
    const greet = lines.findIndex((l, j) => j < 25 && isGreeting(l.trim()))
    for (let j = 0; j <= greet; j++) tags[j] = 'meta'
    const sign = signOffFrom(lines, lines.length)
    if (sign > greet) for (let j = sign; j < lines.length; j++) tags[j] = 'meta'
    return tags
  },
  cv(lines) {
    const tags: Tags = []
    const name = firstLine(lines)
    const headline = lines.findIndex((l, j) => j > name && l.trim())
    for (const [i, raw] of lines.entries()) {
      const l = raw.trim()
      if (!l) continue
      const bare = l.replace(/:$/, '').toLocaleLowerCase()
      const content = stripBullet(l).replace(/^[\p{L} ]{1,30}:/u, '')
      const terms = content.split(/[,;|•·]/).map((t) => t.trim()).filter(Boolean)
      const bullet = isBullet(l)
      if (i === name) tags[i] = 'title'
      else if (i === headline && headlineLike(l)) tags[i] = 'subheading'
      else if (CV_SECTIONS.has(bare) || (l.length <= 40 && isCaps(l))) tags[i] = 'heading'
      else if (!bullet && isContact(l) && !/[.!?]$/.test(l)) tags[i] = 'meta'
      else if (!bullet && l.length <= 100 && DATE_RANGE.test(l) && !/[.!?]$/.test(l)) tags[i] = 'subheading'
      else if (/[.!?]$/.test(l)) continue
      else if (terms.length >= 3 && terms.every((t) => t.length <= 30 && t.split(' ').length <= 4)) tags[i] = 'meta'
      else if (/[|·]/.test(l) && terms.every((t) => t.length <= 40)) tags[i] = 'meta'
    }
    return tags
  }
}

/** `generic`: blog/essay/general, where the opening line and question lines get the title and heading rules too. */
function build(lines: string[], tags: Tags, headings: BlockKind | null, generic = false): Block[] {
  const blocks: Block[] = []
  let cur: Block | null = null
  let fence = false
  const open = (kind: BlockKind, text: string): Block => {
    const b = { kind, text }
    blocks.push(b)
    return b
  }
  const append = (b: Block, text: string) => {
    b.text += '\n' + text
    return b
  }
  for (const [i, line] of lines.entries()) {
    const t = line.trim()
    if (fence) {
      append(cur!, line)
      if (FENCE.test(line)) (fence = false), (cur = null)
      continue
    }
    if (FENCE.test(line)) {
      cur = open('meta', line)
      fence = true
      continue
    }
    if (!t) {
      cur = null
      continue
    }
    const tag = tags[i]
    const md = t.startsWith('#') ? MD_HEADING.exec(t) : null
    if (tag) {
      if (tag !== 'meta') (open(tag, t), (cur = null))
      else cur = cur?.kind === 'meta' ? append(cur, line.trimEnd()) : open(tag, line.trimEnd())
    } else if (md) {
      const text = md[2].replace(/\s#+$/, '').trim() // closing hashes: "## Title ##"
      open(md[1].length === 1 ? 'title' : md[1].length === 2 ? 'heading' : 'subheading', text)
      cur = null
    } else if (/^\s*>/.test(line)) {
      const q = t.replace(/^>\s?/, '')
      cur = cur?.kind === 'quote' ? append(cur, q) : open('quote', q)
    } else if (/^\s*\|/.test(line)) {
      cur = cur?.kind === 'meta' ? append(cur, line.trimEnd()) : open('meta', line.trimEnd())
    } else if (isBullet(line)) {
      cur = open('list-item', stripBullet(t))
    } else if (cur?.kind === 'list-item' && /^\s/.test(line)) {
      append(cur, t)
    } else if (tagsOnly(t)) {
      cur = cur?.kind === 'meta' ? append(cur, t) : open('meta', t)
    } else if (cur?.kind === 'paragraph') {
      append(cur, t)
    } else {
      cur = open('paragraph', t)
    }
  }
  const out: Block[] = []
  const questions: number[] = []
  let opening: Block | null = null
  for (const [i, b] of blocks.entries()) {
    const [head, ...rest] = b.text.split('\n')
    const next = rest[0] ?? blocks[i + 1]?.text
    if (headings && b.kind === 'paragraph' && headingLike(head) && next !== undefined) {
      const caps = isCaps(head)
      if (!rest.length && (caps || head.split(/\s+/).length <= 12)) {
        out.push({ kind: headings, text: head })
        continue
      }
      if (rest.length && (caps || head.endsWith(':') || rest[0].length > head.length * 1.5)) {
        out.push({ kind: headings, text: head }, { kind: 'paragraph', text: rest.join('\n') })
        continue
      }
    }
    // The opening line, when what follows it is clearly longer: "Why does my sourdough collapse?", or a long SEO title.
    if (headings && generic && i === 0 && b.kind === 'paragraph' && next !== undefined && titleLike(head)) {
      const after = rest.length ? rest[0] : blocks.slice(1).map((x) => x.text).join(' ')
      if (after.length > head.length * 1.5) {
        opening = { kind: headings, text: head }
        out.push(opening)
        if (rest.length) out.push({ kind: 'paragraph', text: rest.join('\n') })
        continue
      }
    }
    // One question after another (rhetorical, or a pasted list of them) has no section under it: all stay body text.
    if (headings && generic && i > 0 && next !== undefined && asks(b) && !asks(blocks[i + 1]) && !(i > 1 && asks(blocks[i - 1])))
      questions.push(out.length)
    out.push({ kind: b.kind, text: b.text })
  }
  // Question headings come in sets: a lone "So what went wrong?" is a body line, but a text with another heading (or
  // another such question) is split into sections, and its standalone questions are their headings.
  // An email's sign-off ("Best regards" on its own line) reads as a heading but opens no section, nor does what follows.
  const sign = out.findIndex((b) => SIGN_OFF.test(b.text.split('\n', 1)[0]))
  const others = out.filter((b, k) => k > 0 && (sign < 0 || k < sign) && (b.kind === 'heading' || b.kind === 'subheading')).length
  if (headings && questions.length + others >= 2) for (const k of questions) out[k].kind = headings
  // With nothing else to score, the questions are the text.
  if (!out.some(isBody)) for (const k of questions) out[k].kind = 'paragraph'
  // A question above a code block, or a caption above a link: the line is the text itself, not the title of one.
  if (opening && !out.some(isBody)) opening.kind = 'paragraph'
  return out
}

const TWEET_NUMBER = /^\s*(\(\d{1,2}\)|\d{1,2}\/\d{0,2}|\d{1,2}\.)(\s|$)/

function tweets(lines: string[]): Block[] {
  const out: Block[] = []
  let cur: Block | null = null
  for (const line of lines) {
    const t = line.trim()
    if (!t) {
      cur = null
    } else if (tagsOnly(t)) {
      cur = null
      out.push({ kind: 'meta', text: t })
    } else if (!cur || TWEET_NUMBER.test(t)) {
      cur = { kind: 'paragraph', text: t }
      out.push(cur)
    } else {
      cur.text += '\n' + t
    }
  }
  return out
}
