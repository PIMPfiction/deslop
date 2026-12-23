import type { DeslopOptions } from '@shared/types'
import type { ReactNode } from 'react'
import { Segmented } from './controls'

export function Row({ label, children, id }: { label: string; children: ReactNode; id?: string }) {
  return (
    <div className="row">
      <label className="row-label" htmlFor={id}>
        {label}
      </label>
      {children}
    </div>
  )
}

const EFFORT = {
  quick: { label: 'Quick', rounds: 1, candidates: 1 },
  balanced: { label: 'Balanced', rounds: 3, candidates: 2 },
  thorough: { label: 'Thorough', rounds: 5, candidates: 3 }
} as const

type Effort = keyof typeof EFFORT | 'custom'

const effortOf = (o: DeslopOptions): Effort =>
  (Object.keys(EFFORT) as (keyof typeof EFFORT)[]).find((k) => EFFORT[k].rounds === o.rounds && EFFORT[k].candidates === o.candidates) ?? 'custom'

const SCOPES = [
  { value: 'flagged', label: 'Flagged parts' },
  { value: 'all', label: 'Everything' }
] as const

/** The rewrite choices non-technical users need; the rest lives in Settings › Advanced. The rewriter itself is not
 *  a choice: it is always the local EcoHuman model. */
export function RewriteFields({ value, onChange }: { value: DeslopOptions; onChange: (patch: Partial<DeslopOptions>) => void }) {
  const effort = effortOf(value)
  const efforts = [
    ...(Object.keys(EFFORT) as (keyof typeof EFFORT)[]).map((k) => ({ value: k as Effort, label: EFFORT[k].label })),
    ...(effort === 'custom' ? [{ value: 'custom' as Effort, label: 'Custom' }] : [])
  ]
  return (
    <>
      <Row label="Effort">
        <Segmented label="Effort" value={effort} options={efforts} onChange={(e) => e !== 'custom' && onChange({ rounds: EFFORT[e].rounds, candidates: EFFORT[e].candidates })} />
      </Row>
      <Row label="What to rewrite">
        <Segmented label="What to rewrite" value={value.scope} options={SCOPES} onChange={(scope) => onChange({ scope })} />
      </Row>
    </>
  )
}
