// First-run setup: its steps, and what a download would fetch. Pure, so node:test can import it without a DOM.
import type { ComponentState, ModelsState, Variant } from '@shared/types'

/** A welcome, then a feature each, then the computer and the models. */
export const STEPS = ['welcome', 'detect', 'deslop', 'write', 'system', 'models'] as const
export type Step = (typeof STEPS)[number]

/**
 * Where setup opens. A download that was started decides it, however it ended (quitting leaves it paused); otherwise
 * the step that was open last. The runtime alone being ready says nothing: DESLOP_LLAMA_SERVER makes it so.
 */
export function startStep(models: ModelsState, saved: string | null): Step {
  const started = models.components.some((c) => c.status !== 'missing' && (c.id !== 'runtime' || c.status !== 'ready'))
  if (started) return 'models'
  return STEPS.find((s) => s === saved) ?? STEPS[0]
}

const ACTIVE = new Set<ComponentState['status']>(['queued', 'downloading', 'verifying', 'preparing'])
export const isActive = (c: ComponentState): boolean => ACTIVE.has(c.status)

export const variantOf = (c: ComponentState, id = c.variantId): Variant | undefined => c.variants.find((v) => v.id === id)
export const sizeOf = (c: ComponentState): number => variantOf(c)?.bytes ?? c.bytesTotal
export const rewriterOf = (models: ModelsState): ComponentState | undefined => models.components.find((c) => !c.required)

/** The detector as the app names it; it is downloaded as three components. */
export const DETECTOR = 'EcoSlop-9B'

/** The rewriter choice stays pending until Download, so picking does not uninstall the current one. */
export interface Selection {
  /** Whether to download the rewriter; null until the user decides. */
  include: boolean | null
  /** Its variant; null for the one the main process selected (the recommended one, on a first run). */
  choice: string | null
}

/** The selection as setup saved it before a quit; anything unreadable counts as undecided. */
export function readSelection(saved: string | null): Selection {
  try {
    const s = JSON.parse(saved ?? '{}') as Partial<Selection> | null
    return { include: typeof s?.include === 'boolean' ? s.include : null, choice: typeof s?.choice === 'string' ? s.choice : null }
  } catch {
    return { include: null, choice: null }
  }
}

export interface DownloadPlan {
  /** What the button would download. */
  pending: ComponentState[]
  /** Bytes the button would download. */
  bytes: number
  /** Free space needed until everything pending or already downloading is installed. */
  disk: number
  /** Something pending does not fit in memory. */
  tooLarge: boolean
  /** Part of it is on disk already. */
  resumes: boolean
}

const remaining = (c: ComponentState): number => Math.max(0, sizeOf(c) - c.bytesDone)
/** Runtime archives are unpacked next to themselves before being deleted (Models.fetchFiles). */
const unpacking = (c: ComponentState): number => (c.id === 'runtime' ? 3 * sizeOf(c) : 0)

/** `resume` also picks up paused downloads, so one click continues everything a quit left behind. */
export function downloadPlan(models: ModelsState, sel: { include: boolean; choice: string | null }, resume = false): DownloadPlan {
  const rw = rewriterOf(models)
  const idle = (c: ComponentState): boolean => c.status === 'missing' || (resume && c.status === 'paused')
  const switched = !!rw && !!sel.choice && sel.choice !== rw.variantId
  const chosen = rw && (switched ? variantOf(rw, sel.choice) : variantOf(rw))
  const withRewriter = !!rw && (switched ? sel.include : rw.status === 'paused' ? idle(rw) : sel.include && idle(rw))
  const pending = [...models.components.filter((c) => c.required && idle(c)), ...(withRewriter ? [rw] : [])]
  const bytesOf = (c: ComponentState): number => (c === rw && switched ? (chosen?.bytes ?? 0) : remaining(c))
  const sum = (list: ComponentState[], of: (c: ComponentState) => number): number => list.reduce((n, c) => n + of(c), 0)
  const bytes = sum(pending, bytesOf)
  const active = models.components.filter((c) => isActive(c) && !pending.includes(c))
  return {
    pending,
    bytes,
    disk: bytes + sum(active, remaining) + sum([...pending, ...active], unpacking),
    tooLarge: pending.some((c) => (c === rw ? chosen : variantOf(c))?.fit === 'too-large'),
    resumes: pending.some((c) => c.bytesDone > 0 && !(c === rw && switched))
  }
}

/** What the button's total is made of: the detector's components as one, then the rewriter by its model name. */
export function planParts(models: ModelsState, plan: DownloadPlan, choice: string | null): { name: string; bytes: number }[] {
  const rw = plan.pending.find((c) => !c.required)
  const variant = rw && variantOf(rw, choice ?? undefined)
  const rewriter = !rw ? 0 : variant && variant.id !== rw.variantId ? variant.bytes : remaining(rw)
  return [
    { name: DETECTOR, bytes: plan.bytes - rewriter },
    { name: variant?.name ?? variant?.label ?? rewriterOf(models)?.name ?? '', bytes: rewriter }
  ].filter((p) => p.bytes > 0)
}

/** True unless the free space is known to be too small. */
export const hasRoom = (models: ModelsState, disk: number): boolean => models.freeBytes === null || disk <= models.freeBytes

/**
 * First run suggests everything the three features need: the rewriter too, unless no variant suits this computer's memory
 * or there is no room for both.
 */
export function includeByDefault(models: ModelsState): boolean {
  const rw = rewriterOf(models)
  const fits = !!rw && !!variantOf(rw)?.recommended
  return fits && hasRoom(models, downloadPlan(models, { include: true, choice: null }, true).disk)
}
