// The first-run system check: what this computer has against what the models need. Pure, so node:test can import it
// without a DOM. A probe that failed gives 'unknown', which never blocks.
import type { Api, ModelsState, ProviderState, SystemInfo } from '@shared/types'
import { bytes, num1 } from './format.ts'
import { downloadPlan, hasRoom, rewriterOf, variantOf } from './setup.ts'

/** 'optional': missing, and only one feature needs it. */
export type CheckState = 'ok' | 'warn' | 'block' | 'unknown' | 'optional'

export interface Check {
  id: 'os' | 'gpu' | 'memory' | 'disk' | 'cli'
  label: string
  /** What was found. */
  value: string
  state: CheckState
  /** What it means, and what to do about it. */
  detail: string
}

/**
 * What llama.cpp's prebuilt binaries ask for, from its .github/workflows/release.yml: CMAKE_OSX_DEPLOYMENT_TARGET for
 * macOS; for Linux the glibc of the Ubuntu release they are built on (22.04; 24.04 for CUDA). The app installs the
 * latest build, so these can rise.
 */
export const MIN_MACOS = '13.3'
export const MIN_GLIBC = '2.35'
export const MIN_GLIBC_CUDA = '2.39'
/** Less free space than this after installing is worth a word. */
const SPARE_BYTES = 5e9

/** Compares "13.10" and "13.3" by number. */
export function older(version: string, than: string): boolean {
  const a = version.split('.').map(Number)
  const b = than.split('.').map(Number)
  for (let i = 0; i < b.length; i++) if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) < b[i]
  return false
}

type Found = Omit<Check, 'id' | 'label'>

function os(s: SystemInfo, platform: Api['platform']): Found {
  if (platform === 'darwin') {
    const version = /^macOS (\d+(?:\.\d+)*)/.exec(s.os)?.[1]
    if (!version) return { value: 'macOS', state: 'unknown', detail: `The version could not be read. Deslop needs macOS ${MIN_MACOS} or later.` }
    return older(version, MIN_MACOS)
      ? { value: s.os, state: 'block', detail: `The models need macOS ${MIN_MACOS} or later. Update macOS in System Settings → General.` }
      : { value: s.os, state: 'ok', detail: 'Supported.' }
  }
  if (platform === 'win32') return { value: s.os, state: 'ok', detail: 'Supported.' }
  const min = s.backend === 'CUDA' ? MIN_GLIBC_CUDA : MIN_GLIBC
  if (!s.glibc) return { value: s.os, state: 'unknown', detail: `The glibc version could not be read. The models need ${min} or later.` }
  return older(s.glibc, min)
    ? { value: s.os, state: 'warn', detail: `It has glibc ${s.glibc}, and the models are built for ${min}. They may not start until you update the system.` }
    : { value: s.os, state: 'ok', detail: 'Supported.' }
}

function gpu(s: SystemInfo, platform: Api['platform'], needGb: number): Found {
  const name = s.gpu ?? (s.chip === 'Unknown' ? null : s.chip)
  if (!name) return { value: 'Not recognised', state: 'unknown', detail: 'The models still run, but how fast is not known.' }
  const value = s.gpuMemGb ? `${name}, ${s.gpuMemGb} GB` : name
  if (s.backend === 'CPU') {
    if (platform === 'darwin' && s.chip.includes('Apple'))
      return { value, state: 'warn', detail: 'This is the Intel version of Deslop. Install the Apple Silicon one: it uses the GPU and is much faster.' }
    return { value, state: 'warn', detail: 'No GPU the models can use, so they run on the processor. That works, but is much slower.' }
  }
  if (s.gpuMemGb && needGb > s.gpuMemGb)
    return { value, state: 'warn', detail: `The largest model needs ${num1(needGb)} GB. What the card cannot hold runs from system memory, which is slower.` }
  return { value, state: 'ok', detail: `The models run on the GPU, with ${s.backend}.` }
}

function memory(models: ModelsState, sel: { include: boolean; choice: string | null }): Found {
  const s = models.system
  const value = `${s.memGb} GB`
  const detector = models.components.find((c) => c.id === 'detector-base')
  const base = detector && variantOf(detector)
  if (!base || !(s.budgetGb > 0) || !(s.memGb > 0)) return { value: s.memGb > 0 ? value : 'Unknown', state: 'unknown', detail: 'How much the models can use could not be read.' }
  if (base.fit === 'too-large')
    return { value, state: 'block', detail: `EcoSlop-9B needs ${num1(base.minMemGb)} GB and the models can use ${num1(s.budgetGb)} GB here. It will be very slow or not start.` }
  if (base.fit === 'tight') return { value, state: 'warn', detail: 'Just enough for EcoSlop-9B. Close other large apps while you use it.' }
  const rw = rewriterOf(models)
  const chosen = rw && variantOf(rw, sel.choice ?? undefined)
  if (chosen && sel.include && chosen.fit !== 'too-large')
    return { value, state: 'ok', detail: chosen.fit === 'fits' ? 'Enough to keep both models loaded.' : 'Enough for both models. They take turns, so switching takes a moment.' }
  if (rw && !rw.variants.some((v) => v.recommended))
    return { value, state: 'warn', detail: 'Enough for Detect. EcoHuman, which Deslop and Write need, is too large for this computer.' }
  if (chosen && sel.include)
    return { value, state: 'warn', detail: `Enough for Detect. ${chosen.name ?? chosen.label} needs ${num1(chosen.minMemGb)} GB: choose a smaller one in the next step.` }
  return { value, state: 'ok', detail: 'Enough for EcoSlop-9B.' }
}

function disk(models: ModelsState, sel: { include: boolean; choice: string | null }): Found {
  const free = models.freeBytes
  const { disk: need } = downloadPlan(models, sel, true)
  if (free === null) return { value: 'Unknown', state: 'unknown', detail: `Free space could not be read. Installing the selected models takes up to ${bytes(need)}.` }
  const value = `${bytes(free)} free`
  if (!need) return { value, state: 'ok', detail: 'The selected models are already here.' }
  if (hasRoom(models, need)) {
    // Left out for lack of room, or by choice: say what it would take either way.
    const rw = rewriterOf(models)
    const all = downloadPlan(models, { ...sel, include: true }, true).disk
    if (!sel.include && rw?.variants.some((v) => v.recommended) && !hasRoom(models, all))
      return { value, state: 'warn', detail: `Enough for Detect. Deslop and Write also need EcoHuman: free up ${bytes(all - free)}, or use a folder on another disk.` }
    if (free - need < SPARE_BYTES) return { value, state: 'warn', detail: `Installing the selected models takes up to ${bytes(need)}, which leaves only ${bytes(free - need)}.` }
    return { value, state: 'ok', detail: `Installing the selected models takes up to ${bytes(need)}.` }
  }
  const detectorOnly = downloadPlan(models, { include: false, choice: null }, true).disk
  if (sel.include && hasRoom(models, detectorOnly))
    return { value, state: 'warn', detail: `Enough for Detect only. Free up ${bytes(need - free)} for EcoHuman, or use a folder on another disk.` }
  return { value, state: 'block', detail: `Installing the selected models takes up to ${bytes(need)}. Free up ${bytes(need - free)}, or use a folder on another disk.` }
}

function cli(providers: ProviderState[]): Found {
  const agents = providers.filter((p) => p.id !== 'local')
  if (!agents.length) return { value: 'Unknown', state: 'unknown', detail: 'Only Write needs one.' }
  const found = agents.filter((p) => p.available)
  const broken = agents.find((p) => p.note === 'Could not run')
  if (!found.length && broken) return { value: broken.name, state: 'unknown', detail: 'Found, but it could not be started. Only Write needs it.' }
  if (!found.length) return { value: 'Not found', state: 'optional', detail: 'Only Write needs one. Detect and Deslop work without it, and you can install it later.' }
  const usable = found.filter((p) => p.loggedIn !== false)
  const value = (usable.length ? usable : found).map((p) => p.name).join(', ')
  return usable.length
    ? { value, state: 'ok', detail: 'Write can use it for the first draft.' }
    : { value, state: 'optional', detail: 'Found, but not signed in. Sign in with it before you use Write.' }
}

/** Every check, in the order shown. `include`: whether the rewriter is part of the download. */
export function systemChecks(
  models: ModelsState,
  providers: ProviderState[],
  platform: Api['platform'],
  sel: { include: boolean; choice: string | null }
): Check[] {
  const rw = rewriterOf(models)
  const base = models.components.find((c) => c.id === 'detector-base')
  const needGb = Math.max(base ? (variantOf(base)?.minMemGb ?? 0) : 0, rw && sel.include ? (variantOf(rw, sel.choice ?? undefined)?.minMemGb ?? 0) : 0)
  return [
    { id: 'os', label: 'System', ...os(models.system, platform) },
    { id: 'gpu', label: 'Chip and GPU', ...gpu(models.system, platform, needGb) },
    { id: 'memory', label: 'Memory', ...memory(models, sel) },
    { id: 'disk', label: 'Disk', ...disk(models, sel) },
    { id: 'cli', label: 'Claude Code or Codex', ...cli(providers) }
  ]
}

/** One line for the whole list. */
export function verdict(checks: Check[]): string {
  if (checks.some((c) => c.state === 'block')) return 'Deslop is not likely to work on this computer as it is.'
  if (checks.some((c) => c.state === 'warn')) return 'Deslop runs here, with some limits.'
  return checks.some((c) => c.state === 'unknown') ? 'Nothing found that would stop Deslop.' : 'This computer is ready for Deslop.'
}
