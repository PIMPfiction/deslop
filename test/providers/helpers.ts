// Fake `claude` / `codex` executables: tiny Node scripts that emulate the CLIs' commands and output formats.
import { chmod, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRATCH = process.env.TEST_TMP ?? tmpdir()

export async function tempDir(prefix: string): Promise<string> {
  await mkdir(SCRATCH, { recursive: true })
  // Resolved: a child's process.cwd() is the real path, and on macOS the temp dir sits behind a symlink.
  return realpath(await mkdtemp(join(SCRATCH, `${prefix}-`)))
}

/** Shared tail of every fake: in `hang` mode spawn a grandchild and wait forever (abort/timeout tests). */
const HANG = `
function hang() {
  const { spawn } = require('node:child_process')
  const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  require('node:fs').writeFileSync(process.env.FAKE_PIDS, JSON.stringify([process.pid, g.pid]))
  setInterval(() => {}, 1000)
}
function readStdin(cb) { let s = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (c) => (s += c)); process.stdin.on('end', () => cb(s)) }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
`

const CLAUDE = `
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('2.1.999 (Claude Code)'); process.exit(0) }
if (args[0] === '--help') {
  console.log(['Usage: claude [options] [command] [prompt]', 'Options:',
    '  --include-partial-messages  x', '  --no-session-persistence  x', '  --strict-mcp-config  x',
    '  --permission-mode <mode>  x', '  --tools <tools...>  x', '  --system-prompt <prompt>  x', 'Commands:', '  auth  Manage authentication'].join('\\n'))
  process.exit(0)
}
if (args[0] === 'auth') {
  const out = process.env.FAKE_LOGGED_OUT === '1' || require('node:fs').existsSync(process.env.FAKE_LOGOUT_FILE || '/nonexistent')
  console.log(JSON.stringify({ loggedIn: !out, authMethod: out ? 'none' : 'claude.ai', apiProvider: 'firstParty' }))
  process.exit(out ? 1 : 0)
}
if (args[0] === '-p') {
  if (process.env.FAKE_ARGS) require('node:fs').writeFileSync(process.env.FAKE_ARGS, JSON.stringify({ args, cwd: process.cwd(), system: require('node:fs').readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8') }))
  if (process.env.FAKE_MODE === 'hang') hang()
  else readStdin((input) => {
    out({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], model: 'claude-fake-1' })
    process.stdout.write('not json\\n')
    const words = ('ECHO ' + input.trim()).split(' ')
    for (const w of words) out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w + ' ' } } })
    out({ type: 'result', subtype: 'success', is_error: false, result: words.join(' ') + '\\n', total_cost_usd: 0.5,
      usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: words.length }, modelUsage: { 'claude-fake-1': {} } })
  })
} else { console.error('unknown'); process.exit(1) }
`

const CODEX = `
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('codex-cli 0.99.0'); process.exit(0) }
if (args[0] === '--help') { console.log('Commands:\\n  exec  Run non-interactively\\n  login  Manage login'); process.exit(0) }
if (args[0] === 'exec' && args[1] === '--help') {
  console.log('Options:\\n  --json  x\\n  --ephemeral  x\\n  --skip-git-repo-check  x\\n  --ignore-user-config  x\\n  -s, --sandbox <MODE>  x\\n  --color <COLOR>  x\\n  -C, --cd <DIR>  x')
  process.exit(0)
}
if (args[0] === 'login' && args[1] === 'status') {
  if (process.env.FAKE_LOGGED_OUT === '1') { console.error('Not logged in'); process.exit(1) }
  console.error('Logged in using ChatGPT'); process.exit(0)
}
if (args[0] === 'exec') {
  if (process.env.FAKE_ARGS) require('node:fs').writeFileSync(process.env.FAKE_ARGS, JSON.stringify({ args, cwd: process.cwd() }))
  if (process.env.FAKE_MODE === 'hang') hang()
  else readStdin((input) => {
    out({ type: 'thread.started', thread_id: 't' })
    out({ type: 'turn.started' })
    if (process.env.FAKE_MODE === 'fail') { out({ type: 'error', message: 'Reconnecting... 1/5' }); out({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } }); process.exit(1) }
    out({ type: 'item.completed', item: { id: 'i0', type: 'reasoning', text: 'thinking' } })
    out({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Let me rewrite it.', phase: 'commentary' } })
    out({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'ECHO ' + input.trim() + '\\n', phase: 'final_answer' } })
    out({ type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 20, reasoning_output_tokens: 8 } })
  })
} else { console.error('unknown'); process.exit(2) }
`

export async function writeFake(dir: string, name: 'claude' | 'codex'): Promise<string> {
  const path = join(dir, name)
  await mkdir(dir, { recursive: true })
  await writeFile(path, `#!${process.execPath}\n${HANG}\n${name === 'claude' ? CLAUDE : CODEX}`)
  await chmod(path, 0o755)
  return path
}

/** Resolves once `pid` no longer exists (or rejects after `ms`). */
export async function gone(pid: number, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    if (Date.now() > until) throw new Error(`process ${pid} is still alive`)
    await new Promise((r) => setTimeout(r, 50))
  }
}
