// The transport-independent half of the MCP server: tool definitions, argument checks and JSON-RPC dispatch.
// Speaks both the initialize-based revisions (2024-11-05 … 2025-11-25) and the per-request `_meta` revision 2026-07-28.
import { type Analysis, type DeslopOptions, type DeslopResult, type JobEvent, type JobInput, type McpCall, type McpOutcome, PRESETS, type PresetId, type Score, type Usage } from '../shared/types.ts'

export interface McpCoreDeps {
  detect(input: JobInput, signal: AbortSignal, onEvent?: (e: JobEvent) => void): Promise<{ analysis: Analysis; usage: Usage[] }>
  deslop(input: JobInput, options: DeslopOptions, signal: AbortSignal, onEvent?: (e: JobEvent) => void): Promise<{ result: DeslopResult; usage: Usage[] }>
  defaults(): DeslopOptions
  version: string
  /** Told about every call to a known tool, for the app's activity view. */
  onCall?: (tool: McpCall['tool']) => CallObserver
}

/** Follows one tool call. Exactly one of the three endings is called, last. */
export interface CallObserver {
  event(e: JobEvent): void
  done(outcome: McpOutcome): void
  failed(): void
  cancelled(): void
}

export const DEFAULT_MAX_TEXT = 200_000

const MODERN = '2026-07-28'
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const SUPPORTED = [MODERN, ...LEGACY]
const META_VERSION = 'io.modelcontextprotocol/protocolVersion'
const META_CAPS = 'io.modelcontextprotocol/clientCapabilities'
const META_SERVER = 'io.modelcontextprotocol/serverInfo'

/** While a tool call with a progress token runs, the last progress message is repeated at this interval, so a client
 *  that times out silent calls sees activity during a model load or a long rewrite. */
const HEARTBEAT_MS = 10_000

const INSTRUCTIONS =
  'Deslop runs a local AI-text detector (calibrated against GPTZero and Pangram) and a local rewriter. ' +
  'detect_ai_text scores a text and its paragraphs. deslop_text rewrites the flagged paragraphs until they read as human, ' +
  'keeping titles, headings and contact lines as they are, and returns the new text with before/after scores. ' +
  'Pass preset (email, cv, tweet, …) so the structure is parsed correctly.'

// ---------- Tools ----------

const presetIds = PRESETS.map((p) => p.id)
const prob = { type: 'number', minimum: 0, maximum: 1 }
const verdict = { type: 'string', enum: ['human', 'mixed', 'ai'] }
const scoreProps = {
  label: verdict,
  p_human: prob,
  p_ai: prob,
  p_gptzero_pass: prob,
  p_pangram_pass: prob,
  passes_both: { type: 'boolean' }
}
const scoreSchema = { type: 'object', properties: scoreProps, required: Object.keys(scoreProps) }
const presetArg = { type: 'string', enum: presetIds, description: 'What kind of text this is; drives title/heading/body parsing. Default: general.' }
const usageSchema = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      source: { type: 'string' },
      model: { type: 'string' },
      calls: { type: 'integer' },
      input: { type: 'integer' },
      output: { type: 'integer' },
      cached: { type: 'integer' },
      costUsd: { type: ['number', 'null'] }
    }
  }
}

const TOOL_NAMES: readonly McpCall['tool'][] = ['detect_ai_text', 'deslop_text']
const isTool = (name: unknown): name is McpCall['tool'] => TOOL_NAMES.includes(name as McpCall['tool'])

function toolList(maxText: number) {
  const textArg = { type: 'string', minLength: 1, maxLength: maxText, description: 'The text to process.' }
  const annotations = { readOnlyHint: true, openWorldHint: false }
  return [
    {
      name: 'detect_ai_text',
      title: 'Detect AI text',
      description: 'Scores how likely a text is to be flagged as AI-written, overall and per paragraph. Runs locally.',
      inputSchema: { type: 'object', properties: { text: textArg, preset: presetArg }, required: ['text'], additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          ...scoreProps,
          origin: { type: 'object', properties: { human: prob, raw_ai: prob, humanized_ai: prob } },
          words: { type: 'integer' },
          tokens: { type: 'integer' },
          segments: {
            type: 'array',
            items: {
              type: 'object',
              properties: { kind: { type: 'string' }, label: { type: ['string', 'null'] }, p_human: { type: ['number', 'null'] }, text_preview: { type: 'string' } }
            }
          }
        },
        required: [...Object.keys(scoreProps), 'origin', 'words', 'tokens', 'segments']
      },
      annotations
    },
    {
      name: 'deslop_text',
      title: 'Deslop text',
      description:
        'Rewrites the parts of a text that read as AI-written, re-checking after each round, and returns the new text with before/after scores. ' +
        'Always uses the local rewriter model, never an agent CLI, so it cannot call back into you. Does not modify any file.',
      inputSchema: {
        type: 'object',
        properties: {
          text: textArg,
          preset: presetArg,
          target: { type: 'string', enum: ['both', 'gz5', 'pg41'], description: 'Detector to beat: both, GPTZero (gz5) or Pangram (pg41).' },
          rounds: { type: 'integer', minimum: 1, maximum: 5, description: 'Maximum detect-rewrite rounds.' },
          scope: { type: 'string', enum: ['flagged', 'all'], description: 'Rewrite only flagged paragraphs, or all of them.' }
        },
        required: ['text'],
        additionalProperties: false
      },
      outputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          changed_segments: { type: 'integer' },
          rounds: { type: 'integer' },
          before: scoreSchema,
          after: scoreSchema,
          usage: usageSchema
        },
        required: ['text', 'changed_segments', 'rounds', 'before', 'after', 'usage']
      },
      annotations
    }
  ]
}

const r3 = (n: number): number => Math.round(n * 1000) / 1000

const summary = (s: Score) => ({
  label: s.label,
  p_human: r3(s.pHuman),
  p_ai: r3(s.pAi),
  p_gptzero_pass: r3(s.gz5),
  p_pangram_pass: r3(s.pg41),
  passes_both: s.passesBoth
})

function detectOutput(a: Analysis) {
  const o = a.overall.origin
  return {
    ...summary(a.overall),
    origin: { human: r3(o.human), raw_ai: r3(o.rawAi), humanized_ai: r3(o.humanizedAi) },
    words: a.words,
    tokens: a.tokens,
    segments: a.segments.map((s) => ({
      kind: s.kind,
      label: s.score?.label ?? null,
      p_human: s.score ? r3(s.score.pHuman) : null,
      text_preview: s.text.slice(0, 80)
    }))
  }
}

function parseArgs(name: string, raw: unknown, maxText: number): { input: JobInput; patch: Partial<DeslopOptions> } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('arguments must be an object')
  const a = raw as Record<string, unknown>
  const allowed = name === 'detect_ai_text' ? ['text', 'preset'] : ['text', 'preset', 'target', 'rounds', 'scope']
  const extra = Object.keys(a).find((k) => !allowed.includes(k))
  if (extra) throw new Error(`Unknown argument "${extra}". Allowed: ${allowed.join(', ')}`)
  if (typeof a.text !== 'string' || !a.text.trim()) throw new Error('"text" must be a non-empty string')
  if (a.text.length > maxText) throw new Error(`"text" is longer than ${maxText} characters; split it into parts`)
  const oneOf = <T extends string>(key: string, values: readonly T[]): T | undefined => {
    if (a[key] === undefined) return undefined
    if (!values.includes(a[key] as T)) throw new Error(`"${key}" must be one of: ${values.join(', ')}`)
    return a[key] as T
  }
  const preset = oneOf<PresetId>('preset', presetIds) ?? 'general'
  const patch: Partial<DeslopOptions> = {}
  const target = oneOf('target', ['both', 'gz5', 'pg41'] as const)
  const scope = oneOf('scope', ['flagged', 'all'] as const)
  if (target) patch.target = target
  if (scope) patch.scope = scope
  if (a.rounds !== undefined) {
    if (!Number.isInteger(a.rounds) || (a.rounds as number) < 1 || (a.rounds as number) > 5) throw new Error('"rounds" must be an integer from 1 to 5')
    patch.rounds = a.rounds as number
  }
  return { input: { text: a.text, preset }, patch }
}

/** Job and validation errors are short and user-readable; anything long or carrying a file path is replaced. */
function publicMessage(e: unknown): string {
  const first = (e instanceof Error ? e.message : '').split('\n')[0].trim()
  return first && first.length <= 200 && !/(^|[\s'"(])(\/|~\/|[a-z]:\\)/i.test(first) ? first : 'Deslop could not finish this request'
}

const STAGE: Record<string, string> = {
  'loading-detector': 'Loading the detector',
  scoring: 'Scoring',
  'loading-rewriter': 'Loading the rewriter',
  rewriting: 'Rewriting',
  rescoring: 'Re-scoring'
}

/** One line for a progress notification, or null for events that say nothing new to a caller. */
function progressMessage(e: JobEvent): string | null {
  if (e.type !== 'stage') return null
  const round = e.round === undefined ? '' : ` (round ${e.round})`
  const count = e.total ? ` ${e.done ?? 0}/${e.total}` : ''
  return `${STAGE[e.stage] ?? e.stage}${count}${round}`
}

// ---------- JSON-RPC ----------

type Id = string | number | null
interface Rpc {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: Record<string, unknown>
  result?: unknown
  error?: unknown
}

class RpcError extends Error {
  readonly code: number
  readonly data?: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}

export interface DispatchContext {
  signal: AbortSignal
  /** Whether this message may be served under the 2026-07-28 rules (batches may not). */
  modernAllowed: boolean
  /** Request header lookup by lower-case name, for transports that have headers. */
  header?: (name: string) => string | undefined
  /** Sends a notification that belongs to this request (progress). Without it none are produced. */
  notify?: (message: object) => void
}

export interface Dispatched {
  body: object
  /** Served under the 2026-07-28 rules. */
  modern: boolean
  /** The JSON-RPC error code when `body` is an error. */
  code?: number
}

export const rpcError = (code: number, message: string, id: Id = null) => ({ jsonrpc: '2.0', id, error: { code, message } })

export interface Dispatcher {
  /** Returns the JSON-RPC response, or null when there is nothing to answer. Rejects when the call was aborted. */
  dispatch(raw: unknown, ctx: DispatchContext): Promise<Dispatched | null>
}

export function createDispatcher(deps: McpCoreDeps, opts: { maxText?: number } = {}): Dispatcher {
  const maxText = opts.maxText ?? DEFAULT_MAX_TEXT
  const serverInfo = { name: 'deslop', version: deps.version }

  /** Turns job events into `notifications/progress` for a request that asked for them. */
  function progress(params: Record<string, unknown>, ctx: DispatchContext): { onEvent?: (e: JobEvent) => void; stop(): void } {
    const token = (params._meta as Record<string, unknown> | undefined)?.progressToken
    const notify = ctx.notify
    if (!notify || (typeof token !== 'string' && !Number.isInteger(token))) return { stop: () => {} }
    let n = 0
    let last = 'Waiting for the model'
    const send = (message: string): void => {
      last = message
      notify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: ++n, message } })
    }
    const beat = setInterval(() => send(last), HEARTBEAT_MS)
    beat.unref()
    return {
      onEvent: (e) => {
        const message = progressMessage(e)
        if (message && message !== last) send(message)
      },
      stop: () => clearInterval(beat)
    }
  }

  async function callTool(params: Record<string, unknown>, ctx: DispatchContext) {
    const name = params.name
    const signal = ctx.signal
    if (!isTool(name)) throw new RpcError(-32602, `Unknown tool: ${String(name)}`)
    const ok = (data: object) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false })
    const fail = (message: string) => ({ content: [{ type: 'text', text: message }], isError: true })
    const reporter = progress(params, ctx)
    const observer = deps.onCall?.(name)
    const onEvent = (e: JobEvent): void => {
      reporter.onEvent?.(e)
      observer?.event(e)
    }
    try {
      const { input, patch } = parseArgs(name, params.arguments ?? {}, maxText)
      if (name === 'detect_ai_text') {
        const { analysis } = await deps.detect(input, signal, onEvent)
        observer?.done({ kind: 'detect', label: analysis.overall.label, pHuman: analysis.overall.pHuman })
        return ok(detectOutput(analysis))
      }
      const options: DeslopOptions = { ...deps.defaults(), ...patch, preset: input.preset }
      const { result, usage } = await deps.deslop(input, options, signal, onEvent)
      observer?.done({ kind: 'deslop', changed: result.changed, before: result.before.overall.pHuman, after: result.after.overall.pHuman })
      return ok({
        text: result.after.text,
        changed_segments: result.changed,
        rounds: result.rounds,
        before: summary(result.before.overall),
        after: summary(result.after.overall),
        usage
      })
    } catch (e) {
      if (signal.aborted) {
        observer?.cancelled()
        throw e
      }
      observer?.failed()
      return fail(publicMessage(e))
    } finally {
      reporter.stop()
    }
  }

  function validateModern(method: string, params: Record<string, unknown>, meta: Record<string, unknown>, header: DispatchContext['header']): void {
    const version = meta[META_VERSION]
    if (typeof version !== 'string' || typeof meta[META_CAPS] !== 'object' || meta[META_CAPS] === null)
      throw new RpcError(-32602, `_meta must carry ${META_VERSION} and ${META_CAPS}`)
    if (version !== MODERN) throw new RpcError(-32022, 'Unsupported protocol version', { supported: SUPPORTED, requested: version })
    // The header rules belong to the HTTP transport; stdio has no header layer.
    if (!header) return
    const mismatch = (name: string, expected: unknown): void => {
      const got = header(name.toLowerCase())
      if (got !== expected) throw new RpcError(-32020, `Header mismatch: ${name} is ${got === undefined ? 'missing' : `'${got}'`}, body has '${String(expected)}'`)
    }
    mismatch('MCP-Protocol-Version', version)
    mismatch('Mcp-Method', method)
    if (method === 'tools/call') mismatch('Mcp-Name', params.name)
  }

  async function handle(method: string, params: Record<string, unknown>, ctx: DispatchContext): Promise<object> {
    switch (method) {
      case 'initialize': {
        const asked = params.protocolVersion
        const protocolVersion = typeof asked === 'string' && LEGACY.includes(asked) ? asked : LEGACY[0]
        return { protocolVersion, capabilities: { tools: {} }, serverInfo, instructions: INSTRUCTIONS }
      }
      case 'server/discover':
        return { supportedVersions: SUPPORTED, capabilities: { tools: {} }, _meta: { [META_SERVER]: serverInfo }, instructions: INSTRUCTIONS }
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: toolList(maxText) }
      case 'tools/call':
        return callTool(params, ctx)
      default:
        throw new RpcError(-32601, `Method not found: ${method}`)
    }
  }

  async function dispatch(raw: unknown, ctx: DispatchContext): Promise<Dispatched | null> {
    const msg = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Rpc
    const primitiveId = typeof msg.id === 'string' || typeof msg.id === 'number'
    const id: Id = primitiveId ? (msg.id as string | number) : null
    const params = (typeof msg.params === 'object' && msg.params) || {}
    const meta = (params._meta ?? {}) as Record<string, unknown>
    const headerVersion = ctx.header?.('mcp-protocol-version')
    const modern = ctx.modernAllowed && msg.method !== 'initialize' && (typeof meta[META_VERSION] === 'string' || (!!headerVersion && !LEGACY.includes(headerVersion)))
    const fail = (e: RpcError): Dispatched => ({
      modern,
      code: e.code,
      body: { jsonrpc: '2.0', id, error: { code: e.code, message: e.message, ...(e.data === undefined ? {} : { data: e.data }) } }
    })
    if (msg.id !== undefined && msg.id !== null && !primitiveId) return fail(new RpcError(-32600, 'Invalid request id'))
    // Notifications (well-formed or not) and client-sent responses get no answer.
    if (!primitiveId || typeof msg.method !== 'string') return primitiveId && !('result' in msg || 'error' in msg) ? fail(new RpcError(-32600, 'Invalid request')) : null
    try {
      if (msg.jsonrpc !== '2.0') throw new RpcError(-32600, 'Invalid request')
      if (modern) validateModern(msg.method, params, meta, ctx.header)
      const result = await handle(msg.method, params, ctx)
      return {
        modern,
        body: { jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...result, _meta: { [META_SERVER]: serverInfo } } : result }
      }
    } catch (e) {
      if (e instanceof RpcError) return fail(e)
      throw e
    }
  }

  return { dispatch }
}
