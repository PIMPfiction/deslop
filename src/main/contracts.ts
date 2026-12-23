// Interfaces between the main-process modules (engine, providers, pipeline, wiring).
import type { EventEmitter } from 'node:events'
import type { EngineState, ProviderId, ProviderState, UsageSource } from '@shared/types'

/** Tokens spent by a single model call. */
export interface CallUsage {
  source: UsageSource
  model: string
  input: number
  output: number
  cached: number
  costUsd: number | null
}

/** Uncalibrated detector output for one text. */
export interface RawScore {
  gz5: number
  pg41: number
  /** Logits for [human, raw AI, humanized AI]. */
  origin: [number, number, number]
  tokens: number
  truncated: boolean
}

export interface Detector {
  /** One forward pass. Text beyond the model window (1535 tokens + EOS) is cut and reported as truncated. */
  score(text: string, signal: AbortSignal): Promise<{ raw: RawScore; usage: CallUsage }>
  countTokens(text: string, signal: AbortSignal): Promise<number>
}

export interface RewriteRequest {
  /** Optional system prompt; rewriters that have no system slot prepend it to the prompt. */
  system?: string
  prompt: string
  signal: AbortSignal
  /** Called with the full text generated so far. */
  onText?: (soFar: string) => void
  /** Honoured by the local rewriter only; the agent CLIs have no equivalent option. */
  maxTokens?: number
}

export interface Rewriter {
  readonly id: ProviderId
  /** 'eco' models were trained on one fixed instruction and take no other guidance; 'general' models follow detailed prompts. */
  readonly kind: 'eco' | 'general'
  readonly model: string
  rewrite(req: RewriteRequest): Promise<{ text: string; usage: CallUsage }>
}

/** Owns the llama-server processes for the local models. Emits 'change' with EngineState. */
export interface Engine extends EventEmitter {
  state(): EngineState
  /** Loads the model if needed (may unload the other one first when memory is tight). */
  detector(signal: AbortSignal): Promise<Detector>
  rewriter(signal: AbortSignal): Promise<Rewriter>
  unload(): Promise<void>
}

/** The user's own installed agent CLIs (Claude Code, Codex). */
export interface Providers {
  list(): Promise<ProviderState[]>
  refresh(): Promise<ProviderState[]>
  setModel(id: ProviderId, model: string): Promise<ProviderState[]>
  /** Throws a short, user-readable error when the CLI is missing or not signed in. */
  rewriter(id: Exclude<ProviderId, 'local'>): Promise<Rewriter>
}
