// Published benchmark figures, shown in the Models view. All numbers are author-reported
// (EcoGPT model cards and launch post, December 2026); none were measured by this app.

export interface DetectorBench {
  name: string
  /** % of AI essays caught at the default threshold (100 docs). */
  aiEssays: number
  /** % caught at a 1% human false-flag rate. */
  aiEssaysStrict: number
  /** % of humanized AI caught at a 1% false-flag rate (57 docs). */
  humanizedAi: number
  msPerDoc: number
  open: boolean
}

export const DETECTOR_BENCH: DetectorBench[] = [
  { name: 'EcoSlop-9B', aiEssays: 97.0, aiEssaysStrict: 100, humanizedAi: 61.4, msPerDoc: 16, open: true },
  { name: 'GPTZero 5.0b', aiEssays: 92.0, aiEssaysStrict: 99.0, humanizedAi: 52.6, msPerDoc: 661, open: false },
  { name: 'Morph Prism', aiEssays: 90.0, aiEssaysStrict: 96.0, humanizedAi: 45.6, msPerDoc: 308, open: false },
  { name: 'Pangram 4.1', aiEssays: 94.0, aiEssaysStrict: 94.0, humanizedAi: 7.0, msPerDoc: 1968, open: false },
  { name: 'Desklib v1', aiEssays: 77.0, aiEssaysStrict: 52.0, humanizedAi: 14.0, msPerDoc: 84, open: true },
  { name: 'SuperAnnotate', aiEssays: 87.0, aiEssaysStrict: 29.0, humanizedAi: 7.0, msPerDoc: 27, open: true }
]

export interface RewriterBench {
  /** Matches Variant.group. */
  group: string
  params: string
  /** % of 64 held-out AI drafts whose single-pass rewrite passes both detectors, as scored by EcoSlop-9B. */
  jointPass: number
  /** % passing the mechanical checks (length, numbers and dates kept, no loops). */
  fidelity: number
  /** % passing both of the above. */
  strict: number
  /** Median rewrite length relative to the draft. */
  lengthRatio: number
  /** Share of numbers kept, 0-1. */
  numbersKept: number
}

export const REWRITER_BENCH: RewriterBench[] = [
  { group: 'Mini 9B', params: '9B', jointPass: 53.1, fidelity: 67.2, strict: 32.8, lengthRatio: 0.998, numbersKept: 0.986 },
  { group: 'Mini 27B', params: '27B', jointPass: 79.7, fidelity: 60.9, strict: 42.2, lengthRatio: 0.823, numbersKept: 0.911 },
  { group: 'Mini 14B', params: '14.8B', jointPass: 37.5, fidelity: 75.0, strict: 28.1, lengthRatio: 0.95, numbersKept: 0.936 },
  { group: 'EcoHuman-1', params: '122.6B', jointPass: 48.4, fidelity: 53.1, strict: 20.3, lengthRatio: 0.956, numbersKept: 0.889 }
]

export const BENCH_SOURCE = { label: 'EcoGPT model cards', url: 'https://huggingface.co/ecogpt' }
