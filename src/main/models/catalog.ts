// Static description of the Hugging Face hosted components. Byte sizes are fallbacks for offline use;
// the real sizes and sha256 come from the HF tree API at runtime.
import type { ComponentId, Fit } from '@shared/types'

export interface CatalogFile {
  /** Path inside the HF repo. Stored locally under its base name. */
  path: string
  bytes: number
}

export interface CatalogVariant {
  id: string
  label: string
  /** The model without its quantization, for display ("EcoHuman 27B"). Rewriter variants only; `label` stays the usage ledger's key. */
  name?: string
  repo: string
  /** Model family, keyed by the benchmark table (src/shared/benchmarks.ts). */
  group?: string
  /** Folder (relative to the models dir) holding the files; '' for the models dir itself. */
  folder: string
  files: CatalogFile[]
}

export type HfComponentId = Exclude<ComponentId, 'runtime'>

/**
 * A recommendation candidate, picked when memory reaches minBudgetGb and the variant meets `needs`:
 * 'fits' (default) next to the detector, 'alone' within 90% of the budget by itself (the app swaps
 * models), or 'runs' when it is merely not too large.
 */
export interface Rung {
  id: string
  minBudgetGb?: number
  needs?: 'fits' | 'alone' | 'runs'
}

export interface HfComponent {
  id: HfComponentId
  /** Best first; the first rung that qualifies wins, else the last. */
  ladder: Rung[]
  /** Loaded next to the detector, so the detector's memory is reserved when judging fit. */
  withDetector: boolean
  /** false for files that are not loaded as a standalone model (minMemGb 0). */
  sized: boolean
  variants: CatalogVariant[]
}

export interface ComponentMeta {
  name: string
  license: string
  required: boolean
}

export const META: Record<ComponentId, ComponentMeta> = {
  runtime: { name: 'llama.cpp', license: 'MIT', required: true },
  'detector-base': { name: 'Qwen3.5 9B Base', license: 'Apache-2.0', required: true },
  'detector-adapter': { name: 'EcoSlop-9B', license: 'Attribution', required: true },
  rewriter: { name: 'EcoHuman', license: 'Research only', required: false }
}

export const ADAPTER_FOLDER = 'dualdet-v3-9b'

const BASE_REPO = 'mradermacher/Qwen3.5-9B-Base-GGUF'
const BASE_QUANTS: [string, number][] = [
  ['Q3_K_M', 4623524928],
  ['Q4_K_M', 5629109312],
  ['Q5_K_M', 6467970112],
  ['Q6_K', 7359259712],
  ['Q8_0', 9527501888]
]

const mini = (size: '9b' | '14b' | '27b', quant: string, bytes: number): CatalogVariant => ({
  id: `${size}-${quant}`,
  label: `Mini ${size.toUpperCase()} · ${quant}`,
  name: `EcoHuman ${size.toUpperCase()}`,
  group: `Mini ${size.toUpperCase()}`,
  repo: `ecogpt/humanizer-mini-${size}-GGUF`,
  folder: '',
  files: [{ path: `humanizer-mini-${size}-${quant}.gguf`, bytes }]
})

const V195B_REPO = 'ecogpt/humanizer-v195b-GGUF'
/** EcoHuman-1. Sharded quants live in a repo subfolder; locally each gets its own folder so llama.cpp finds the shards by name. */
const v195b = (quant: string, shards: number[]): CatalogVariant => ({
  id: `v195b-${quant}`,
  label: `EcoHuman-1 · ${quant}`,
  name: 'EcoHuman-1',
  group: 'EcoHuman-1',
  repo: V195B_REPO,
  folder: shards.length > 1 ? `humanizer-v195b-${quant}` : '',
  files:
    shards.length > 1
      ? shards.map((bytes, i) => ({
          path: `${quant}/humanizer-v195b-${quant}-${pad5(i + 1)}-of-${pad5(shards.length)}.gguf`,
          bytes
        }))
      : [{ path: `humanizer-v195b-${quant}.gguf`, bytes: shards[0] }]
})

const pad5 = (n: number): string => String(n).padStart(5, '0')

export const HF_COMPONENTS: HfComponent[] = [
  {
    id: 'detector-base',
    ladder: [{ id: 'Q4_K_M' }, { id: 'Q3_K_M' }],
    withDetector: false,
    sized: true,
    variants: BASE_QUANTS.map(([quant, bytes]) => ({
      id: quant,
      label: quant,
      group: 'EcoSlop-9B',
      repo: BASE_REPO,
      folder: '',
      files: [{ path: `Qwen3.5-9B-Base.${quant}.gguf`, bytes }]
    }))
  },
  {
    id: 'detector-adapter',
    ladder: [{ id: 'v3' }],
    withDetector: false,
    sized: false,
    variants: [
      {
        id: 'v3',
        label: 'DualDet v3',
        repo: 'ecogpt/dualdet-v3-9b',
        folder: ADAPTER_FOLDER,
        files: [
          { path: 'dualdet_v3.safetensors', bytes: 614948632 },
          { path: 'meta.json', bytes: 419 },
          { path: 'LICENSE', bytes: 2442 }
        ]
      }
    ]
  },
  {
    id: 'rewriter',
    // From the model cards' 64-doc suite: 27B passes detectors far more often than 9B, so it is preferred
    // wherever it runs, even if the app must swap it with the detector (the author lists it for 24 GB GPUs
    // and 32 GB Macs). 14B scores below 9B and EcoHuman-1 below 27B: both are offered, never recommended.
    ladder: [
      { id: '27b-Q4_K_M', minBudgetGb: 22, needs: 'alone' },
      { id: '27b-Q3_K_M', minBudgetGb: 22, needs: 'runs' },
      { id: '9b-Q4_K_M' }
    ],
    withDetector: true,
    sized: true,
    variants: [
      mini('9b', 'Q4_K_M', 5681010624),
      mini('9b', 'Q6_K', 7359256512),
      mini('9b', 'Q8_0', 9527498688),
      mini('27b', 'Q3_K_M', 13509847968),
      mini('27b', 'Q4_K_M', 16742042528),
      mini('27b', 'Q6_K', 22082530208),
      mini('14b', 'Q4_K_M', 9001757696),
      mini('14b', 'Q6_K', 12121942016),
      mini('14b', 'Q8_0', 15698538496),
      v195b('IQ2_XXS', [32430554272]),
      v195b('IQ3_XXS', [39996217664, 7012820032]),
      v195b('Q4_K_M', [39899172768, 33320463840])
    ]
  }
]

export interface Sampling {
  temperature: number
  top_p: number
  min_p: number
  presence_penalty: number
}

export interface RewriterInfo {
  variantId: string
  family: 'mini' | 'v195b'
  /** With the quantization: the key usage is recorded under. */
  label: string
  /** Without the quantization, for display: "EcoHuman 27B", "EcoHuman-1". */
  name: string
  sampling: Sampling
}

/** From the model cards. */
const SAMPLING: Record<RewriterInfo['family'], Sampling> = {
  mini: { temperature: 0.95, top_p: 0.96, min_p: 0.02, presence_penalty: 0.08 },
  v195b: { temperature: 1.02, top_p: 0.96, min_p: 0.02, presence_penalty: 0.09 }
}

export function rewriterInfo(v: CatalogVariant): RewriterInfo {
  const family = v.id.startsWith('v195b-') ? 'v195b' : 'mini'
  return { variantId: v.id, family, label: v.label, name: v.name ?? v.label, sampling: SAMPLING[family] }
}

const round1 = (n: number): number => Math.round(n * 10) / 10

/** GiB a variant needs: weights + 10% + 2 GiB for context and runtime. */
export const minMemGb = (bytes: number): number => round1((bytes / 2 ** 30) * 1.1 + 2)

/**
 * GiB the models can use. Metal's working set is about 2/3-3/4 of unified memory; with an NVIDIA card
 * llama.cpp keeps what does not fit in VRAM in system RAM, so the larger of the two counts.
 */
export function memoryBudget(m: {
  platform: NodeJS.Platform
  arch: string
  ramGb: number
  vramGb: number | null
}): number {
  if (m.platform === 'darwin' && m.arch === 'arm64') return round1(m.ramGb * 0.7)
  return round1(m.vramGb ? Math.max(m.vramGb, m.ramGb * 0.6) : m.ramGb)
}

/** 'fits' with 10% headroom next to what must stay loaded with it; 'tight' when only alone or near the limit. */
export function fit(minMemGb: number, budgetGb: number, reserveGb: number): Fit {
  if (minMemGb > budgetGb) return 'too-large'
  return minMemGb + reserveGb <= budgetGb * 0.9 ? 'fits' : 'tight'
}

export interface Assessed {
  id: string
  minMemGb: number
  fit: Fit
  recommended: boolean
}

/**
 * Sizes, fits and the recommendation for one component. The first ladder rung that qualifies wins, else
 * the last rung; nothing is recommended when that would be 'too-large'.
 */
export function assess(c: HfComponent, bytes: Map<string, number>, budgetGb: number, detectorGb: number): Assessed[] {
  const out = c.variants.map((v): Assessed => {
    const min = c.sized ? minMemGb(bytes.get(v.id) ?? 0) : 0
    return { id: v.id, minMemGb: min, fit: fit(min, budgetGb, c.withDetector ? detectorGb : 0), recommended: false }
  })
  const of = (id: string | undefined) => out.find((v) => v.id === id)
  const qualifies = (r: Rung): boolean => {
    const v = of(r.id)
    if (!v || budgetGb < (r.minBudgetGb ?? 0)) return false
    if (r.needs === 'alone') return v.minMemGb <= budgetGb * 0.9
    return r.needs === 'runs' ? v.fit !== 'too-large' : v.fit === 'fits'
  }
  const rung = c.ladder.find(qualifies) ?? c.ladder.at(-1)
  const pick = of(rung?.id)
  if (pick && pick.fit !== 'too-large') pick.recommended = true
  return out
}
