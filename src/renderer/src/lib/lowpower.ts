// When to suggest macOS Low Power Mode during a long local rewrite. Pure, so node:test can import it without a DOM.
import type { Api, LowPowerState, SlotStatus } from '@shared/types'

/** A rewrite must have been running this long before the hint is worth showing (rewrites take 1 to 3 minutes). */
export const HINT_AFTER_MS = 45_000

/** Where the switch is. Laptops show it under Battery, desktop Macs under Energy. */
export const LOW_POWER_PATH = 'System Settings → Battery (or Energy) → Low Power Mode'

export interface HintInput {
  platform: Api['platform']
  /** The user closed the hint once; it never comes back. */
  dismissed: boolean
  /** It has already appeared in this app run. */
  shownThisRun: boolean
  /** From pmset, read when the tip is due. */
  lowPower: LowPowerState
  /** How long the current local rewrite has been running, or null when none is. */
  rewritingMs: number | null
}

export function shouldShowHint(i: HintInput): boolean {
  if (i.platform !== 'darwin' || i.dismissed || i.shownThisRun) return false
  // Already on: nothing to suggest. Unknown (old macOS, pmset missing): the advice still applies and is dismissible.
  if (i.lowPower === 'on') return false
  return i.rewritingMs !== null && i.rewritingMs >= HINT_AFTER_MS
}

/** The running job and when its first rewrite started. */
export interface Rewrite {
  job: string
  since: number
}

/**
 * The running job's rewrite clock. The engine's rewriter slot is busy only during each request and drops back between
 * requests and rounds, so the clock starts at the job's first busy rewriter and lasts until that job ends. The next
 * queued job starts its own: a short rewrite followed by a long check is not a long rewrite.
 */
export function rewriteStart(prev: Rewrite | null, rewriter: SlotStatus, job: string | null, now: number): Rewrite | null {
  if (job === null) return null
  if (prev?.job === job) return prev
  return rewriter === 'busy' ? { job, since: now } : null
}
