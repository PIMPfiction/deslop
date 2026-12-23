// Calibration math of DualDet-v3-9B, ported from detector.py in ecogpt/dualdet-v3-9b.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Score } from '@shared/types'
import type { RawScore } from '../contracts'

export interface Calibration {
  plattGz5: { a: number; b: number }
  plattPg41: { a: number; b: number }
  tauGz5: number
  tauPg41: number
}

/** Values shipped in the model's meta.json; used when the file is unreadable. */
export const DEFAULT_CALIBRATION: Calibration = {
  plattGz5: { a: 0.69712, b: 0.40658 },
  plattPg41: { a: 0.37976, b: 0.21353 },
  tauGz5: -0.7615,
  tauPg41: -2.241
}

const HUMAN_THRESHOLD = 0.7
const AI_THRESHOLD = 0.35

export function calibrationFromMeta(meta: Record<string, unknown>): Calibration {
  const pair = (v: unknown, d: { a: number; b: number }) => {
    const o = (v ?? {}) as { a?: unknown; b?: unknown }
    return { a: Number.isFinite(o.a) ? Number(o.a) : d.a, b: Number.isFinite(o.b) ? Number(o.b) : d.b }
  }
  const num = (v: unknown, d: number) => (Number.isFinite(v) ? Number(v) : d)
  return {
    plattGz5: pair(meta.platt_gz5, DEFAULT_CALIBRATION.plattGz5),
    plattPg41: pair(meta.platt_pg41, DEFAULT_CALIBRATION.plattPg41),
    tauGz5: num(meta.tau_gz5, DEFAULT_CALIBRATION.tauGz5),
    tauPg41: num(meta.tau_pg41, DEFAULT_CALIBRATION.tauPg41)
  }
}

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, x))))

export function calibrate(raw: RawScore, c: Calibration = DEFAULT_CALIBRATION): Score {
  const gz5 = sigmoid(c.plattGz5.a * raw.gz5 + c.plattGz5.b)
  const pg41 = sigmoid(c.plattPg41.a * raw.pg41 + c.plattPg41.b)
  const max = Math.max(...raw.origin)
  const exps = raw.origin.map((v) => Math.exp(Math.max(-60, v - max)))
  const total = exps[0] + exps[1] + exps[2]
  const pHuman = Math.min(gz5, pg41)
  const passesGz5 = raw.gz5 >= c.tauGz5
  const passesPg41 = raw.pg41 >= c.tauPg41
  return {
    label: pHuman >= HUMAN_THRESHOLD ? 'human' : pHuman <= AI_THRESHOLD ? 'ai' : 'mixed',
    pHuman,
    pAi: 1 - pHuman,
    gz5,
    pg41,
    origin: { human: exps[0] / total, rawAi: exps[1] / total, humanizedAi: exps[2] / total },
    passesGz5,
    passesPg41,
    passesBoth: passesGz5 && passesPg41,
    gz5PassAt: sigmoid(c.plattGz5.a * c.tauGz5 + c.plattGz5.b),
    pg41PassAt: sigmoid(c.plattPg41.a * c.tauPg41 + c.plattPg41.b),
    gz5Logit: raw.gz5,
    pg41Logit: raw.pg41,
    tokens: raw.tokens,
    truncated: raw.truncated
  }
}

/** Token-weighted mean of the logits of several windows of one long document. */
export function combine(raws: RawScore[]): RawScore {
  const tokens = raws.reduce((n, r) => n + r.tokens, 0) || 1
  const mean = (pick: (r: RawScore) => number): number => raws.reduce((s, r) => s + pick(r) * r.tokens, 0) / tokens
  return {
    gz5: mean((r) => r.gz5),
    pg41: mean((r) => r.pg41),
    origin: [mean((r) => r.origin[0]), mean((r) => r.origin[1]), mean((r) => r.origin[2])],
    tokens,
    truncated: false
  }
}

/** Calibration from the adapter folder's meta.json; the shipped defaults when it cannot be read. */
export function readCalibration(adapterDir: string): Calibration {
  try {
    return calibrationFromMeta(JSON.parse(readFileSync(join(adapterDir, 'meta.json'), 'utf8')) as Record<string, unknown>)
  } catch {
    return DEFAULT_CALIBRATION
  }
}
