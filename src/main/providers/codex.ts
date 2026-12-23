// OpenAI Codex (`codex exec --json`) as a plain text rewriter: read-only sandbox, no shell, no web search, no saved session.
import type { CallUsage, Rewriter, RewriteRequest } from '../contracts.ts'
import { hasFlag } from './detect.ts'
import { lastLine, runCli } from './run.ts'

/** 'default' means "do not pass -m": the CLI picks the model the user's plan allows. */
export const CODEX_MODELS = ['default', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra']

/** `--ephemeral` requires an argv prompt; the document goes on stdin, which the CLI appends as context. */
const ARGV_PROMPT = 'Follow the developer instructions for the text provided on stdin.'
const PLAIN_SYSTEM = 'Follow the instructions in the text on stdin. Reply with only the requested text.'

/** Without it the user's config.toml (MCP servers, profiles) would apply under approval_policy="never": refuse instead. */
const REQUIRED = '--ignore-user-config'
const OPTIONAL = ['--ephemeral', '--skip-git-repo-check', '--ignore-rules']
const UPDATE = 'Update Codex to use it here'

/** A TOML basic string; JSON escapes are valid TOML except that DEL must be escaped too. */
const tomlString = (s: string): string => JSON.stringify(s).replace(/\x7f/g, '\\u007f')

export function codexArgs(model: string, help: string, workDir: string, system: string): string[] {
  if (!hasFlag(help, REQUIRED)) throw new Error(UPDATE)
  const args = ['exec', '--json', REQUIRED]
  for (const flag of OPTIONAL) if (hasFlag(help, flag)) args.push(flag)
  args.push('--sandbox', 'read-only')
  if (hasFlag(help, '--color')) args.push('--color', 'never')
  args.push('-C', workDir)
  if (model !== 'default') args.push('-m', model)
  for (const kv of [
    'model_reasoning_effort="low"',
    'web_search="disabled"',
    // Feature key names follow the docs; not verified against a live CLI (none installed here).
    'features.shell_tool=false',
    'features.unified_exec=false',
    'approval_policy="never"',
    'project_doc_max_bytes=0',
    'history.persistence="none"',
    `developer_instructions=${tomlString(system)}`
  ])
    args.push('-c', kv)
  args.push(ARGV_PROMPT)
  return args
}

const TOOL_ITEMS = ['command_execution', 'mcp_tool_call', 'file_change', 'web_search']

/** Consumes `codex exec --json` JSONL events. `codex exec` does not stream partial text. */
export function codexStream(model: string) {
  const messages: { text: string; phase?: string }[] = []
  let usage: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number } | null = null
  let failure: string | null = null
  return {
    line(raw: string): void {
      let e: any
      try {
        e = JSON.parse(raw)
      } catch {
        return
      }
      // Defence in depth: the document is untrusted, so any tool activity stops the run (the thrown error kills the process tree).
      if ((e?.type === 'item.started' || e?.type === 'item.completed') && TOOL_ITEMS.includes(e.item?.type))
        throw new Error('Codex tried to use a tool; stopped for safety')
      if (e?.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string')
        messages.push({ text: e.item.text, phase: e.item.phase })
      else if (e?.type === 'turn.completed') usage = e.usage ?? {}
      else if (e?.type === 'turn.failed') failure = e.error?.message ?? 'Codex turn failed'
      // Top-level `error` events also report transient reconnects; they only count if the turn never completes.
      else if (e?.type === 'error' && typeof e.message === 'string') failure ??= e.message
    },
    finish(code: number | null, stderr: string): { text: string; usage: CallUsage } {
      const answer = messages.findLast((m) => m.phase === 'final_answer') ?? messages.findLast((m) => m.phase !== 'commentary')
      if (!usage || !answer) throw new Error(codexError(failure ?? (lastLine(stderr) || `Codex exited with code ${code}`), model))
      return {
        text: answer.text.trim(),
        usage: {
          source: 'codex',
          model,
          // input_tokens already includes the cached part; output_tokens already includes reasoning tokens.
          input: usage.input_tokens ?? 0,
          cached: usage.cached_input_tokens ?? 0,
          output: usage.output_tokens ?? 0,
          costUsd: null
        }
      }
    }
  }
}

function codexError(message: string, model: string): string {
  if (/unexpected argument|unrecognized|unknown (option|flag)/i.test(message)) return UPDATE
  if (/\b401\b|unauthori[sz]ed|not logged in|codex login/i.test(message)) return 'Codex is not signed in — run `codex login`'
  if (/usage limit|rate limit|\b429\b/i.test(message)) return 'Codex usage limit reached'
  if (model !== 'default' && /model/i.test(message)) return `Codex cannot use the model "${model}": ${message.slice(0, 200)}`
  return message.split('\n')[0].slice(0, 300)
}

/** `codex login status`: exit 0 = credentials present. Output is mapped to fixed notes so no key fragment is ever kept. */
export function codexLogin(code: number | null, output: string): { loggedIn: boolean; note: string } {
  if (code !== 0) return { loggedIn: false, note: 'Not signed in' }
  if (/chatgpt/i.test(output)) return { loggedIn: true, note: 'Signed in · ChatGPT' }
  if (/api key/i.test(output)) return { loggedIn: true, note: 'API key' }
  return { loggedIn: true, note: 'Signed in' }
}

export function codexRewriter(o: { bin: string; model: string; help: string; workDir: string; env: NodeJS.ProcessEnv }): Rewriter {
  return {
    id: 'codex',
    kind: 'general',
    model: o.model,
    async rewrite(req: RewriteRequest) {
      const stream = codexStream(o.model)
      const r = await runCli({
        bin: o.bin,
        args: codexArgs(o.model, o.help, o.workDir, req.system || PLAIN_SYSTEM),
        stdin: req.prompt,
        cwd: o.workDir,
        env: o.env,
        signal: req.signal,
        onLine: stream.line
      })
      const out = stream.finish(r.code, r.stderr)
      req.onText?.(out.text)
      return out
    }
  }
}
