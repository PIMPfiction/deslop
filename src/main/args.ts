// Validation of everything the renderer sends over IPC. Each guard returns the typed value or throws.
import { isAbsolute } from 'node:path'
import type { Block, BlockKind, Chat, ComponentId, DeslopOptions, ExportFormat, GenerateRequest, JobInput, PresetId, ProviderId, Settings, WriterId } from '@shared/types'
import { PRESETS } from '../shared/types.ts'

export class ArgError extends Error {}

/** Characters of text a job or an export may carry (a long book is ~1M). */
export const MAX_TEXT = 2_000_000
const MAX_BLOCKS = 50_000
const MAX_PATHS = 100
const MAX_CHAT_BYTES = 64 * 1024 * 1024

const COMPONENTS: readonly ComponentId[] = ['runtime', 'detector-base', 'detector-adapter', 'rewriter']
const PROVIDERS: readonly ProviderId[] = ['local', 'claude', 'codex']
const WRITERS: readonly WriterId[] = ['claude', 'codex']
/** Characters of a request to write a text. */
const MAX_PROMPT = 20_000
const PRESET_IDS: readonly PresetId[] = PRESETS.map((p) => p.id)
const KINDS: readonly BlockKind[] = ['title', 'heading', 'subheading', 'paragraph', 'list-item', 'quote', 'meta']
const FORMATS: readonly ExportFormat[] = ['txt', 'md', 'docx', 'pdf']
const ID = /^[A-Za-z0-9_-]{1,128}$/

type Obj = Record<string, unknown>

const fail = (what: string): never => {
  throw new ArgError(`Invalid ${what}`)
}
const obj = (v: unknown, what: string): Obj => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : fail(what))
const str = (v: unknown, what: string, max: number): string => (typeof v === 'string' && v.length <= max ? v : fail(what))
const oneOf = <T>(v: unknown, options: readonly T[], what: string): T => (options.includes(v as T) ? (v as T) : fail(what))
const int = (v: unknown, min: number, max: number, what: string): number =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : fail(what)
const list = <T>(v: unknown, max: number, what: string, item: (x: unknown) => T): T[] =>
  Array.isArray(v) && v.length <= max ? v.map(item) : fail(what)

export const componentId = (v: unknown): ComponentId => oneOf(v, COMPONENTS, 'component')
export const componentIds = (v: unknown): ComponentId[] => list(v, COMPONENTS.length, 'components', componentId)
export const providerId = (v: unknown): ProviderId => oneOf(v, PROVIDERS, 'provider')
export const shortId = (v: unknown, what = 'id'): string => (typeof v === 'string' && ID.test(v) ? v : fail(what))
export const name = (v: unknown, what: string): string => {
  const s = str(v, what, 200).trim()
  return s ? s : fail(what)
}

function blocks(v: unknown): Block[] {
  return list(v, MAX_BLOCKS, 'blocks', (b) => {
    const o = obj(b, 'block')
    return { kind: oneOf(o.kind, KINDS, 'block kind'), text: str(o.text, 'block text', MAX_TEXT) }
  })
}

export function jobInput(v: unknown): JobInput {
  const o = obj(v, 'input')
  const text = str(o.text, 'text', MAX_TEXT)
  if (!text.trim()) fail('text')
  return { text, preset: oneOf(o.preset, PRESET_IDS, 'preset'), ...(o.blocks === undefined ? {} : { blocks: blocks(o.blocks) }) }
}

export function deslopOptions(v: unknown): DeslopOptions {
  const o = obj(v, 'options')
  return {
    preset: oneOf(o.preset, PRESET_IDS, 'preset'),
    scope: oneOf(o.scope, ['flagged', 'all'] as const, 'scope'),
    target: oneOf(o.target, ['both', 'gz5', 'pg41'] as const, 'target'),
    rounds: int(o.rounds, 1, 5, 'rounds'),
    candidates: int(o.candidates, 1, 4, 'candidates')
  }
}

export function generateRequest(v: unknown): GenerateRequest {
  const o = obj(v, 'request')
  const prompt = str(o.prompt, 'prompt', MAX_PROMPT)
  if (!prompt.trim()) fail('prompt')
  return { prompt, preset: oneOf(o.preset, PRESET_IDS, 'preset'), writer: oneOf(o.writer, WRITERS, 'writer') }
}

/** Absolute local paths only: no network shares (`\\server\share` would send NTLM credentials on Windows). */
export const paths = (v: unknown): string[] =>
  list(v, MAX_PATHS, 'paths', (p) => {
    const s = str(p, 'path', 4096)
    return s && !s.includes('\0') && !/^[\\/]{2}/.test(s) && isAbsolute(s) ? s : fail('path')
  })

export interface ExportArgs {
  format: ExportFormat
  name: string
  text: string
  blocks?: Block[]
}

export function exportArgs(v: unknown): ExportArgs {
  const o = obj(v, 'export')
  return {
    format: oneOf(o.format, FORMATS, 'format'),
    name: safeFileName(str(o.name, 'name', 1000)),
    text: str(o.text, 'text', MAX_TEXT),
    ...(o.blocks === undefined ? {} : { blocks: blocks(o.blocks) })
  }
}

/** A default file name for the save dialog: no path separators, reserved characters or leading dots. */
export function safeFileName(s: string): string {
  const clean = s
    .replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120)
    .trim()
  return clean || 'Untitled'
}

export function chat(v: unknown): Chat {
  const o = obj(v, 'chat')
  shortId(o.id, 'chat id')
  str(o.title, 'chat title', 1000)
  if (typeof o.updatedAt !== 'number' || !Number.isFinite(o.updatedAt)) fail('chat time')
  if (!Array.isArray(o.messages)) fail('chat messages')
  if (JSON.stringify(o).length > MAX_CHAT_BYTES) fail('chat size')
  return o as unknown as Chat
}

/** Shape only; the store sanitizes every field. */
export const settingsPatch = (v: unknown): Partial<Settings> => obj(v, 'settings') as Partial<Settings>

/** Sites the app links to (model cards, publisher, releases). */
const EXTERNAL_HOSTS = ['huggingface.co', 'github.com', 'ecogpt.com']

/** The URL if it is https on an allowed host (or a subdomain of one), without credentials; otherwise null. */
export function externalUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 2048) return null
  try {
    const u = new URL(v)
    const host = u.hostname.toLowerCase()
    const known = EXTERNAL_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))
    return u.protocol === 'https:' && known && !u.username && !u.password ? u.href : null
  } catch {
    return null
  }
}
