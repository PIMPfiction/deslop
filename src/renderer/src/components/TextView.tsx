import { memo, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Analysis, BlockKind, Score, Segment } from '@shared/types'
import { diffWords } from '../lib/diff'
import { pct } from '../lib/format'

interface Props {
  /** One segment per block. */
  analysis: Analysis
  /** When given, each segment shows a word diff against the segment with the same id. */
  before?: Analysis
  live?: { segmentId: number; text: string }
  tweets?: boolean
}

const TWEET_LIMIT = 280

/** 0 = reads human … 4 = reads strongly AI. */
const heatBin = (s: Score): number => Math.min(4, Math.floor(s.pAi * 5))

const TAG: Record<BlockKind, 'h3' | 'h4' | 'h5' | 'p' | 'blockquote'> = {
  title: 'h3',
  heading: 'h4',
  subheading: 'h5',
  paragraph: 'p',
  'list-item': 'p',
  quote: 'blockquote',
  meta: 'p'
}

/** Structured text with a per-segment heatmap. Scored segments share one Tab stop; arrow keys move between them. */
export const TextView = memo(function TextView({ analysis, before, live, tweets }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const tipId = useId()
  const [tip, setTip] = useState<{ seg: Segment; el: HTMLElement } | null>(null)
  const scored = analysis.segments.filter((s) => s.score)
  const [active, setActive] = useState<number | undefined>(scored[0]?.id)
  const prior = before && new Map(before.segments.map((s) => [s.id, s.text]))
  const tabStop = scored.some((s) => s.id === active) ? active : scored[0]?.id

  const move = (e: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
    const id = (e.target as HTMLElement).dataset.seg
    if (!step || id === undefined) return
    e.preventDefault()
    const i = scored.findIndex((s) => s.id === Number(id))
    const next = scored[Math.min(scored.length - 1, Math.max(0, i + step))]
    setActive(next.id)
    root.current?.querySelector<HTMLElement>(`[data-seg="${next.id}"]`)?.focus()
  }

  const content = (s: Segment): ReactNode => {
    if (live?.segmentId === s.id)
      return (
        <span className="seg live">
          {live.text}
          <span className="caret" aria-hidden="true" />
        </span>
      )
    if (prior) return renderDiff(prior.get(s.id) ?? '', s.text)
    if (!s.score) return s.text
    const show = (el: HTMLElement) => setTip({ seg: s, el })
    return (
      <mark
        className={`seg h${heatBin(s.score)}`}
        data-seg={s.id}
        tabIndex={s.id === tabStop ? 0 : -1}
        aria-describedby={tip?.seg.id === s.id ? tipId : undefined}
        onMouseEnter={(e) => show(e.currentTarget)}
        onMouseLeave={() => setTip(null)}
        onFocus={(e) => {
          setActive(s.id)
          show(e.currentTarget)
        }}
        onBlur={() => setTip(null)}
      >
        {s.text}
      </mark>
    )
  }

  return (
    <div ref={root} className={tweets ? 'text prose tweets' : 'text prose'} onKeyDown={move}>
      {analysis.segments.map((s) => {
        if (tweets && s.kind === 'paragraph') {
          const chars = [...(live?.segmentId === s.id ? live.text : s.text)].length
          return (
            <div key={s.id} className="tweet">
              <p>{content(s)}</p>
              <span className={chars > TWEET_LIMIT ? 'tweet-count over' : 'tweet-count'}>
                {chars}/{TWEET_LIMIT}
              </span>
            </div>
          )
        }
        const Tag = TAG[s.kind]
        return (
          <Tag key={s.id} className={`k-${s.kind}`}>
            {content(s)}
          </Tag>
        )
      })}
      {tip?.seg.score && root.current && createPortal(<SegmentTip id={tipId} score={tip.seg.score} anchor={tip.el} bound={root.current} />, document.body)}
    </div>
  )
})

function renderDiff(a: string, b: string): ReactNode {
  return diffWords(a, b).map((p, i) => (p.op === 'eq' ? <span key={i}>{p.text}</span> : p.op === 'ins' ? <ins key={i}>{p.text}</ins> : <del key={i}>{p.text}</del>))
}

/** Sits above the segment, or below it when there is no room above inside the text view. */
function SegmentTip({ id, score, anchor, bound }: { id: string; score: Score; anchor: HTMLElement; bound: HTMLElement }) {
  const ref = useRef<HTMLDivElement>(null)
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden' })
  useLayoutEffect(() => {
    const tip = ref.current!.getBoundingClientRect()
    const box = anchor.getBoundingClientRect()
    const a = anchor.getClientRects()[0] ?? box
    // The CSS margin is the gap; a fixed element's margin adds to `top`.
    const gap = parseFloat(getComputedStyle(ref.current!).marginTop) || 0
    const above = a.top - tip.height - gap >= bound.getBoundingClientRect().top
    setStyle({
      left: Math.max(gap, Math.min(a.left, innerWidth - tip.width - gap)),
      top: above ? a.top - tip.height - 2 * gap : box.bottom
    })
  }, [anchor, bound])
  return (
    <div ref={ref} id={id} className="seg-pop glass glass-strong" style={style} role="tooltip">
      <dl>
        <dt>GPTZero 5.0b</dt>
        <dd>{pct(score.gz5)}</dd>
        <dt>Pangram 4.1</dt>
        <dd>{pct(score.pg41)}</dd>
      </dl>
      <OriginBar origin={score.origin} />
    </div>
  )
}

export const ORIGIN_LABEL = { human: 'Human-written', rawAi: 'AI', humanizedAi: 'Humanized AI' } as const
export type OriginKey = keyof typeof ORIGIN_LABEL
export const ORIGIN_CLASS: Record<OriginKey, string> = { human: 'o-human', rawAi: 'o-raw', humanizedAi: 'o-humanized' }

/** Stacked origin bar with a legend; `omit` leaves one share out of the legend when it is shown elsewhere. */
export function OriginBar({ origin, omit }: { origin: Score['origin']; omit?: OriginKey }) {
  const keys = Object.keys(ORIGIN_LABEL) as OriginKey[]
  return (
    <div className="origin">
      <div className="origin-bar" role="img" aria-label={keys.map((k) => `${ORIGIN_LABEL[k]} ${pct(origin[k])}`).join(', ')}>
        {keys.map((k) => (
          <span key={k} className={ORIGIN_CLASS[k]} style={{ flexGrow: origin[k] }} />
        ))}
      </div>
      <ul className="legend">
        {keys
          .filter((k) => k !== omit)
          .map((k) => (
            <li key={k}>
              <i className={ORIGIN_CLASS[k]} />
              {ORIGIN_LABEL[k]}
              <b>{pct(origin[k])}</b>
            </li>
          ))}
      </ul>
    </div>
  )
}
