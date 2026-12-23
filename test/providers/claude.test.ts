import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { claudeArgs, claudeLogin, claudeStream } from '../../src/main/providers/claude.ts'

const fixture = (name: string): string[] => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').split('\n')

function feed(lines: string[], alias = 'haiku') {
  const seen: string[] = []
  const s = claudeStream(alias, (t) => seen.push(t))
  for (const l of lines) s.line(l)
  return { seen, finish: () => s.finish(0, '') }
}

test('recorded success stream (claude 2.1.353, haiku): deltas, final text, usage', () => {
  const { seen, finish } = feed(fixture('claude-success.jsonl'))
  const out = finish()
  assert.equal(out.text, 'The meeting has also been rescheduled.')
  assert.equal(seen.at(-1), 'The meeting has also been rescheduled.')
  assert.ok(seen.length >= 2, 'text arrives in several deltas')
  assert.deepEqual(out.usage, { source: 'claude', model: 'claude-haiku-5-5', input: 1238, cached: 1236, output: 15, costUsd: 0.00002006 })
})

test('recorded bad-model stream: is_error with subtype success becomes a short message', () => {
  const { seen, finish } = feed(fixture('claude-bad-model.jsonl'), 'nonexistent-model-zz')
  assert.deepEqual(seen, [])
  assert.throws(finish, { message: 'Claude Code cannot use the model "nonexistent-model-zz"' })
})

const result = (r: object): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: '', ...r })

test('error results map to actionable messages', () => {
  const cases: [string[], RegExp][] = [
    [[result({ api_error_status: 401, result: 'Invalid API key · Please run /login' })], /not signed in — run `claude` and \/login/],
    [[JSON.stringify({ type: 'assistant', error: 'authentication_failed', message: {} }), result({ result: 'auth' })], /not signed in/],
    [[result({ api_error_status: 429, result: "You've hit your limit · resets 5pm" })], /^Claude usage limit reached$/],
    [[result({ result: 'Claude AI usage limit reached|1797804600' })], /^Claude usage limit reached$/],
    [[result({ subtype: 'error_max_turns', is_error: false })], /stopped before answering/],
    [[result({ subtype: 'error_during_execution', errors: ['Overloaded'] })], /^Overloaded$/],
    [[result({ subtype: 'error_during_execution' })], /^Claude Code failed \(error_during_execution\)$/]
  ]
  for (const [lines, message] of cases) assert.throws(feed(lines).finish, { message })
})

test('a stream without a result reports stderr', () => {
  const s = claudeStream('sonnet')
  s.line('garbage')
  assert.throws(() => s.finish(1, 'something\nError: Input must be provided\n'), { message: 'Error: Input must be provided' })
  assert.throws(() => claudeStream('sonnet').finish(3, ''), { message: 'Claude Code exited with code 3' })
})

test('sub-agent deltas and thinking deltas are not part of the answer', () => {
  const ev = (delta: object, parent: string | null = null) => JSON.stringify({ type: 'stream_event', parent_tool_use_id: parent, event: { type: 'content_block_delta', delta } })
  const { seen } = feed([ev({ type: 'thinking_delta', thinking: 'hmm' }), ev({ type: 'text_delta', text: 'x' }, 'toolu_1'), ev({ type: 'text_delta', text: 'ok' })])
  assert.deepEqual(seen, ['ok'])
})

test('args: lock-down flags always (fail closed), harmless flags only when --help lists them', () => {
  const head = ['-p', '--output-format', 'stream-json', '--verbose', '--max-turns', '1', '--tools', '', '--strict-mcp-config', '--permission-mode', 'dontAsk']
  const full = claudeArgs('haiku', '', '/tmp/s.txt')
  assert.deepEqual(full, [...head, '--include-partial-messages', '--no-session-persistence', '--disable-slash-commands', '--safe-mode', '--model', 'haiku', '--system-prompt-file', '/tmp/s.txt'])
  assert.ok(!full.includes('--bare'))
  // A help text that lists none of the safety flags still gets all of them.
  const bare = claudeArgs('default', 'Options:\n  --verbose  x\n  --no-session-persistence  x\n  --system-prompt-snapshot <on|off>', '/s')
  assert.deepEqual(bare, [...head, '--no-session-persistence', '--system-prompt-file', '/s'])
})

test('an unknown lock-down flag asks for an update', () => {
  assert.throws(() => claudeStream('sonnet').finish(1, "error: unknown option '--strict-mcp-config'\n"), { message: 'Update Claude Code to use it here' })
})

test('the stream is stopped when init reports tools or MCP servers', () => {
  const init = (o: object) => JSON.stringify({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], model: 'm', ...o })
  assert.doesNotThrow(() => claudeStream('sonnet').line(init({})))
  assert.throws(() => claudeStream('sonnet').line(init({ tools: ['Bash'] })), /stopped for safety/)
  assert.throws(() => claudeStream('sonnet').line(init({ mcp_servers: [{ name: 'x', status: 'connected' }] })), /stopped for safety/)
})

test('auth status: exit code decides, loginMethod/authMethod give the note', () => {
  assert.deepEqual(claudeLogin(0, '{"loggedIn":true,"authMethod":"claude.ai"}'), { loggedIn: true, note: 'Signed in · claude.ai' })
  assert.deepEqual(claudeLogin(0, '{"loggedIn":true,"loginMethod":"api_key"}'), { loggedIn: true, note: 'API key' })
  assert.deepEqual(claudeLogin(0, '{"loggedIn":true,"authMethod":"something_new"}'), { loggedIn: true, note: 'Signed in' })
  assert.deepEqual(claudeLogin(1, '{"loggedIn":false,"authMethod":"none"}'), { loggedIn: false, note: 'Not signed in' })
  assert.deepEqual(claudeLogin(2, 'crash'), { loggedIn: null })
})
