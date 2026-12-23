import type { CSSProperties, ReactNode } from 'react'
import { BrandMark } from './Icon'

// The three features in miniature, in the markup and colours the app itself uses. Each plays once and rests on its
// finished picture, which is also all that reduced motion shows: the styles (setup.css) only describe where a part
// comes from, and `at` says when, in seconds.

const at = (seconds: number, more?: CSSProperties): CSSProperties => ({ '--at': `${seconds}s`, ...more }) as CSSProperties

const DEMOS = { welcome: Welcome, detect: Detect, deslop: Deslop, write: Write }

/** Decorative: the sentence below it says the same. A new `key` plays it again. */
export function Demo({ feature }: { feature: keyof typeof DEMOS }) {
  const Scene = DEMOS[feature]
  return (
    <div className="stage" aria-hidden="true">
      <div className="demo">
        <Scene />
      </div>
    </div>
  )
}

/** The app's mark: four lines are written, then one of them loosens. */
function Welcome() {
  return (
    <svg className="demo-logo demo-in" style={at(0)} viewBox="0 0 1024 1024">
      <rect width="1024" height="1024" rx="230" className="demo-logo-tile" />
      {[309, 436, 714].map((y, i) => (
        <path key={y} d={`M242 ${y}H782`} className="demo-logo-line" style={at(0.25 + i * 0.12)} />
      ))}
      <path d="M242 582C320 548 340 536 390 536C480 536 540 613 634 613C690 613 720 594 782 566" className="demo-logo-wave" style={at(0.49)} />
    </svg>
  )
}

const READ: { heat: number; human: string; text: string }[] = [
  { heat: 4, human: '6%', text: "In today's fast-paced landscape, seamless collaboration unlocks value for every stakeholder." },
  { heat: 0, human: '94%', text: 'We tried it with eleven shops in March. Two dropped out before Easter.' },
  { heat: 2, human: '52%', text: 'The results were encouraging, and several valuable lessons emerged.' }
]

/** Paragraph by paragraph the text takes on its heat and a score, then the whole gets its verdict. */
function Detect() {
  return (
    <div className="demo-card glass">
      <div className="demo-turn">
        <div className="hero demo-out" style={at(2.9)}>
          <span className="hero-num">Scoring</span>
        </div>
        <div className="hero demo-in" style={at(3)}>
          <span className="verdict v-mixed">Mixed</span>
          <span className="hero-num">49% human</span>
        </div>
      </div>
      <div className="demo-text">
        {READ.map((p, i) => (
          <p key={i} className="demo-scored">
            <span>
              <mark className={`seg h${p.heat} demo-read`} style={at(0.6 + i * 0.75)}>
                {p.text}
              </mark>
            </span>
            <span className="demo-score demo-in" style={at(1.05 + i * 0.75)}>
              {p.human}
            </span>
          </p>
        ))}
      </div>
    </div>
  )
}

/** Plain text, or [flagged words, their replacement]. */
type Piece = string | [string, string]

/** Flagged words are struck out one after another, and their replacements open up beside them. */
function Swaps({ pieces, from, step }: { pieces: Piece[]; from: number; step: number }): ReactNode {
  let n = 0
  return pieces.map((p, i) => {
    if (typeof p === 'string') return <span key={i}>{p}</span>
    const when = from + n++ * step
    return (
      <span key={i}>
        <del style={at(when)}>{p[0]}</del>
        <ins style={at(when + 0.2)}>{p[1]}</ins>
      </span>
    )
  })
}

const REWRITE: Piece[] = [
  ["In today's fast-paced world,", 'These days'],
  ' most teams ',
  ['leverage', 'use'],
  ' some tool to ',
  ['seamlessly navigate', 'get through'],
  ' their inbox. ',
  ['It is important to note that a robust', 'But a clear'],
  ' subject line still ',
  ['plays a pivotal role.', 'does most of the work.']
]

function Deslop() {
  return (
    <div className="demo-card glass">
      <div className="demo-turn">
        <div className="hero demo-out" style={at(4.4)}>
          <span className="verdict v-ai">AI</span>
          <span className="hero-num">7% human</span>
        </div>
        <div className="hero demo-in" style={at(4.5)}>
          <span className="verdict v-human">Human</span>
          <span className="hero-num">
            <span className="faint">7% → </span>91% human
          </span>
        </div>
      </div>
      <p className="demo-text demo-swaps">
        <Swaps pieces={REWRITE} from={0.9} step={0.65} />
      </p>
    </div>
  )
}

const PROMPT = 'Tell Sam the report will be two days late'
const DRAFT: Piece[] = [
  'Hi Sam, ',
  ['I hope this email finds you well. I wanted to let you know that', 'quick note:'],
  ' the report will be two days late. ',
  ["Please don't hesitate to reach out should you have any questions.", 'Shout if that is a problem.']
]

/** A typed prompt, a draft that fades in from an agent CLI, then the local rewrite of it. */
function Write() {
  return (
    <>
      <div className="demo-bubble">
        <span className="demo-type" style={at(0.4, { '--chars': PROMPT.length } as CSSProperties)}>
          {PROMPT}
        </span>
      </div>
      <div className="demo-card glass demo-in" style={at(2.1)}>
        <div className="demo-by">
          <BrandMark id="claude" />
          Claude Code
          <span className="faint">or</span>
          <BrandMark id="codex" />
          Codex
          <span className="faint">writes</span>
          <span className="demo-by-local demo-in" style={at(4)}>
            <span className="faint">→</span> EcoHuman <span className="faint">rewrites</span>
          </span>
        </div>
        <p className="demo-text demo-swaps demo-stream" style={at(2.4)}>
          <Swaps pieces={DRAFT} from={4.2} step={0.9} />
        </p>
      </div>
    </>
  )
}
