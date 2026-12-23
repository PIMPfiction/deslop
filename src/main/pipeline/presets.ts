// What each preset changes: how body blocks are grouped for scoring, extra rules for prompt-following rewriters,
// and extra mechanical checks on every rewrite.
import type { PresetId } from '@shared/types'

export interface PresetRule {
  /** Shown to general rewriters as the text type. */
  name: string
  /** 'words': group blocks up to a word budget; 'run': every unbroken run of body blocks (a CV role); 'block': one each. */
  units: 'words' | 'run' | 'block'
  rules: readonly string[]
  maxBlockChars?: number
  noFirstPerson?: boolean
  noNewEmoji?: boolean
}

export const PRESET_RULES: Record<PresetId, PresetRule> = {
  general: { name: 'general text', units: 'words', rules: [] },
  essay: {
    name: 'essay',
    units: 'words',
    rules: ['Keep the thesis, the order of the argument and every citation as written.', 'Keep the academic register; do not make it chatty.']
  },
  email: {
    name: 'email',
    units: 'words',
    rules: [
      'Keep the subject line, greeting and sign-off exactly as given.',
      'Keep the same level of formality, the same requests and every date and deadline.'
    ]
  },
  tweet: {
    name: 'tweet or thread (each block is one tweet)',
    units: 'block',
    rules: [
      'Each block is one tweet and must stay at 280 characters or fewer.',
      'Keep every hashtag, @mention and link. Add no hashtags or emoji.',
      'Keep thread numbering such as "1/" exactly as written.'
    ],
    maxBlockChars: 280,
    noNewEmoji: true
  },
  cv: {
    name: 'CV / résumé',
    units: 'run',
    rules: [
      'Keep section headings, employers, job titles, dates, metrics and skill names verbatim.',
      'Bullets stay bullets and start with a verb. Use no first-person pronouns.',
      'Do not invent or inflate achievements.'
    ],
    noFirstPerson: true
  },
  'cover-letter': {
    name: 'cover letter',
    units: 'words',
    rules: [
      'Keep the addressee, the role, company names and the closing as written.',
      'Stay professional and specific. Make no new claims about experience or skills.'
    ]
  },
  linkedin: {
    name: 'LinkedIn post',
    units: 'words',
    rules: [
      'Keep the short-paragraph layout and every hashtag, @mention and link. Add no hashtags or emoji.',
      'Keep the first person and the conversational tone if the draft has them.'
    ],
    noNewEmoji: true
  },
  blog: {
    name: 'blog post',
    units: 'words',
    rules: ['Keep links, code and commands exactly as written.', "Keep the author's tone. Do not add a summary or a call to action."]
  }
}

export const presetRule = (id: PresetId): PresetRule => PRESET_RULES[id] ?? PRESET_RULES.general

/** Tweet length in code points, as the validator and the UI count it (not X's weighted count). */
export const tweetLength = (text: string): number => [...text].length
