// What the data-flow animation and the MCP strip show. Pure, so node:test can import it without a DOM.
import type { McpActivity, McpCall } from '@shared/types'
import { count, ms, pct } from './format.ts'

/** Data moving in, data held back, or nothing. Only the first two animate. */
export type Flow = 'in' | 'held' | 'still'

/** Shared by a window result's status and an MCP call's state. */
export function flowOf(state: McpCall['state'] | 'queued' | 'error'): Flow {
  if (state === 'running') return 'in'
  return state === 'waiting' || state === 'queued' ? 'held' : 'still'
}

/** How long a finished call's outcome stays on the strip before it settles. */
export const OUTCOME_MS = 6000

export type McpView =
  /** Nothing to show: the window looks as it does without MCP. */
  | { phase: 'none' }
  /** A call is running, or waiting when none runs. `more`: other calls in flight. */
  | { phase: 'live'; call: McpCall; more: number }
  /** The last call has just ended; look again at `until` (epoch ms). */
  | { phase: 'outcome'; call: McpCall; until: number }
  /** Another Deslop process has or wants the models. */
  | { phase: 'other'; state: 'has' | 'wants' }
  /** Only the button that opens the recent calls. */
  | { phase: 'settled' }

/** `serverOn`: the MCP server setting. Off and idle shows nothing. */
export function mcpView({ calls, otherProcess }: McpActivity, serverOn: boolean, now: number): McpView {
  const live = calls.filter((c) => c.endedAt === undefined)
  if (live.length) return { phase: 'live', call: live.find((c) => c.state === 'running') ?? live.at(-1)!, more: live.length - 1 }
  const last = calls.reduce<McpCall | null>((a, c) => (!a || c.endedAt! > a.endedAt! ? c : a), null)
  if (last && last.endedAt! + OUTCOME_MS > now) return { phase: 'outcome', call: last, until: last.endedAt! + OUTCOME_MS }
  if (otherProcess) return { phase: 'other', state: otherProcess }
  return serverOn && last ? { phase: 'settled' } : { phase: 'none' }
}

const VERDICT = { human: 'Human', mixed: 'Mixed', ai: 'AI' } as const

/** An ended call in a few words, without its duration. */
export function outcomeText({ state, outcome: o }: McpCall): string {
  if (state === 'failed') return 'Failed'
  if (state === 'cancelled') return 'Cancelled'
  if (!o) return 'Finished'
  if (o.kind === 'detect') return `${VERDICT[o.label]}, ${pct(o.pHuman)} human`
  return o.changed ? `${count(o.changed, 'segment')} changed, ${pct(o.after)} human` : `Nothing changed, ${pct(o.after)} human`
}

/** From arrival to the end, waiting included: what the client saw. Empty while the call is in flight. */
export const tookText = (c: McpCall): string => (c.endedAt === undefined ? '' : ms(Math.max(0, c.endedAt - c.at)))

export const OTHER_TEXT = {
  has: 'Another Deslop has the models',
  wants: 'Another Deslop wants the models'
} as const

/** For the live region: changes with a call's state, not with its progress. */
export function announcement(v: McpView): string {
  if (v.phase === 'live') return `MCP call ${v.call.tool} ${v.call.state}`
  if (v.phase === 'outcome') return `MCP call ${v.call.tool}: ${outcomeText(v.call)}`
  return v.phase === 'other' ? OTHER_TEXT[v.state] : ''
}
