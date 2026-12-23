// Claude Code (`claude -p`) as a plain text rewriter: no tools, no MCP servers, no project context, no saved session.
import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CallUsage, Rewriter, RewriteRequest } from '../contracts.ts'
import { hasFlag } from './detect.ts'
import { lastLine, runCli } from './run.ts'

export const CLAUDE_MODELS = ['sonnet', 'opus', 'haiku', 'fable', 'default']

/** Replaces Claude Code's agent prompt when the caller gives none. */
const PLAIN_SYSTEM = 'Follow the instructions in the user message. Reply with only the requested text.'

const NOT_SIGNED_IN = 'Claude Code is not signed in — run `claude` and /login'

/** Lock-down flags, always passed: a version that does not know them exits with "unknown option", which is the safe failure. */
const REQUIRED = ['--tools', '', '--strict-mcp-config', '--permission-mode', 'dontAsk']
/** Harmless flags, passed only when the installed version's --help lists them. `--safe-mode` also turns off
 *  user-level CLAUDE.md, hooks, plugins and MCP servers. `--max-turns` and `--system-prompt-file` are not
 *  listed in 2.1.x help but are accepted. */
const OPTIONAL = ['--include-partial-messages', '--no-session-persistence', '--disable-slash-commands', '--safe-mode']

const UPDATE = 'Update Claude Code to use it here'

export function claudeArgs(model: string, help: string, systemFile: string): string[] {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--max-turns', '1', ...REQUIRED]
  for (const flag of OPTIONAL) if (hasFlag(help, flag)) args.push(flag)
  if (model !== 'default') args.push('--model', model)
  // A file keeps long or multi-line prompts off the command line (cmd.exe cannot pass newlines).
  args.push('--system-prompt-file', systemFile)
  return args
}

interface ResultEvent {
  subtype?: string
  is_error?: boolean
  result?: string
  errors?: string[]
  api_error_status?: number | null
  total_cost_usd?: number
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number }
  modelUsage?: Record<string, unknown>
}

/** Consumes `--output-format stream-json` lines. */
export function claudeStream(alias: string, onText?: (soFar: string) => void) {
  let text = ''
  let initModel: string | null = null
  let errorKind: string | null = null
  let result: ResultEvent | null = null
  return {
    line(raw: string): void {
      let e: any
      try {
        e = JSON.parse(raw)
      } catch {
        return
      }
      if (e?.type === 'system' && e.subtype === 'init') {
        // Defence in depth: the document is untrusted, so a run that somehow has tools or MCP servers is stopped.
        if (e.tools?.length || e.mcp_servers?.length) throw new Error('Claude Code started with tools enabled; stopped for safety')
        if (typeof e.model === 'string') initModel = e.model
      } else if (e?.type === 'stream_event' && !e.parent_tool_use_id && e.event?.delta?.type === 'text_delta') {
        text += e.event.delta.text ?? ''
        onText?.(text)
      } else if (e?.type === 'assistant' && typeof e.error === 'string') errorKind = e.error
      else if (e?.type === 'result') result = e
    },
    finish(code: number | null, stderr: string): { text: string; usage: CallUsage } {
      if (!result) throw new Error(/unknown option/i.test(stderr) ? UPDATE : lastLine(stderr) || `Claude Code exited with code ${code}`)
      if (result.is_error || result.subtype !== 'success') throw new Error(claudeError(result, errorKind, alias))
      const u = result.usage ?? {}
      const cached = u.cache_read_input_tokens ?? 0
      return {
        text: (result.result ?? text).trim(),
        usage: {
          source: 'claude',
          model: Object.keys(result.modelUsage ?? {})[0] ?? initModel ?? alias,
          input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + cached,
          cached,
          output: u.output_tokens ?? 0,
          costUsd: typeof result.total_cost_usd === 'number' ? result.total_cost_usd : null
        }
      }
    }
  }
}

function claudeError(r: ResultEvent, kind: string | null, alias: string): string {
  const detail = [r.result, ...(r.errors ?? [])].filter(Boolean).join(' ').trim()
  if (r.api_error_status === 401 || kind === 'authentication_failed' || /not logged in|\/login|invalid api key/i.test(detail)) return NOT_SIGNED_IN
  if (r.api_error_status === 429 || kind === 'rate_limit' || /usage limit|limit reached/i.test(detail)) return 'Claude usage limit reached'
  if (r.api_error_status === 404 || kind === 'model_not_found') return `Claude Code cannot use the model "${alias}"`
  if (r.subtype === 'error_max_turns') return 'Claude Code stopped before answering'
  return (detail.split('\n')[0] ?? '').slice(0, 300) || `Claude Code failed (${r.subtype ?? 'error'})`
}

/** `claude auth status` (JSON, exit 0 = signed in). Field names differ across versions. */
export function claudeLogin(code: number | null, stdout: string): { loggedIn: boolean | null; note?: string } {
  let s: { authMethod?: string; loginMethod?: string; apiProvider?: string } = {}
  try {
    s = JSON.parse(stdout)
  } catch {
    if (code !== 0 && code !== 1) return { loggedIn: null }
  }
  if (code !== 0) return { loggedIn: false, note: 'Not signed in' }
  const method = s.loginMethod ?? s.authMethod
  const notes: Record<string, string> = {
    'claude.ai': 'Signed in · claude.ai',
    oauth_token: 'Signed in · token',
    api_key: 'API key',
    api_key_helper: 'API key helper',
    third_party: 'Third-party provider'
  }
  return { loggedIn: true, note: (method && notes[method]) ?? 'Signed in' }
}

export function claudeRewriter(o: { bin: string; model: string; help: string; workDir: string; env: NodeJS.ProcessEnv }): Rewriter {
  return {
    id: 'claude',
    kind: 'general',
    model: o.model,
    async rewrite(req: RewriteRequest) {
      const systemFile = join(tmpdir(), `deslop-system-${randomUUID()}.txt`)
      await writeFile(systemFile, req.system || PLAIN_SYSTEM, { encoding: 'utf8', mode: 0o600 })
      try {
        const stream = claudeStream(o.model, req.onText)
        const r = await runCli({
          bin: o.bin,
          args: claudeArgs(o.model, o.help, systemFile),
          stdin: req.prompt,
          cwd: o.workDir,
          env: o.env,
          signal: req.signal,
          onLine: stream.line
        })
        return stream.finish(r.code, r.stderr)
      } finally {
        await rm(systemFile, { force: true })
      }
    }
  }
}
