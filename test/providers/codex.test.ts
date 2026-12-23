import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codexArgs, codexLogin, codexStream } from '../../src/main/providers/codex.ts'

const j = (o: object): string => JSON.stringify(o)

test('final_answer wins over commentary; usage is taken raw', () => {
  const s = codexStream('gpt-6.2-sol')
  for (const l of [
    j({ type: 'thread.started', thread_id: 't' }),
    'Reading prompt from stdin...',
    j({ type: 'item.completed', item: { type: 'agent_message', text: 'Working on it', phase: 'commentary' } }),
    j({ type: 'item.completed', item: { type: 'agent_message', text: ' Final text \n', phase: 'final_answer' } }),
    j({ type: 'item.completed', item: { type: 'agent_message', text: 'late commentary', phase: 'commentary' } }),
    j({ type: 'turn.completed', usage: { input_tokens: 900, cached_input_tokens: 600, output_tokens: 40, reasoning_output_tokens: 12 } })
  ])
    s.line(l)
  assert.deepEqual(s.finish(0, ''), {
    text: 'Final text',
    usage: { source: 'codex', model: 'gpt-6.2-sol', input: 900, cached: 600, output: 40, costUsd: null }
  })
})

test('without phases the last agent_message is the answer', () => {
  const s = codexStream('default')
  s.line(j({ type: 'item.completed', item: { type: 'agent_message', text: 'one' } }))
  s.line(j({ type: 'item.completed', item: { type: 'agent_message', text: 'two' } }))
  s.line(j({ type: 'turn.completed', usage: {} }))
  assert.equal(s.finish(0, '').text, 'two')
})

test('turn.failed and error events become short messages', () => {
  const failed = (message: string, model = 'default') => {
    const s = codexStream(model)
    s.line(j({ type: 'error', message: 'Reconnecting... 1/5' }))
    s.line(j({ type: 'turn.failed', error: { message } }))
    return () => s.finish(1, '')
  }
  assert.throws(failed("You've hit your usage limit. Upgrade to Pro"), { message: 'Codex usage limit reached' })
  assert.throws(failed('unexpected status 401 Unauthorized'), { message: 'Codex is not signed in — run `codex login`' })
  assert.throws(failed("The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.", 'gpt-6.3-astra'), { message: /^Codex cannot use the model "gpt-6.3-astra": The 'gpt-6.3-astra' model/ })
  assert.throws(failed('stream disconnected before completion'), { message: 'stream disconnected before completion' })
  const lone = codexStream('default')
  lone.line(j({ type: 'error', message: 'Reconnecting... 2/5' }))
  assert.throws(() => lone.finish(1, ''), { message: 'Reconnecting... 2/5' })
  assert.throws(() => codexStream('default').finish(2, 'Error: failed to load auth\n'), { message: 'Error: failed to load auth' })
})

test('args: locked-down exec, developer instructions as a TOML string, -m only for a concrete model', () => {
  const help = '  --json\n  --ephemeral\n  --skip-git-repo-check\n  --ignore-user-config\n  --color <COLOR>'
  const a = codexArgs('default', help, '/w', 'Rewrite "this".\nKeep\ttabs \x7f')
  assert.deepEqual(a.slice(0, 9), ['exec', '--json', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never'])
  assert.ok(!a.includes('--ignore-rules'), 'unlisted flag dropped')
  assert.ok(!a.includes('-m'))
  assert.deepEqual(a.slice(9, 11), ['-C', '/w'])
  assert.equal(a.at(-2), 'developer_instructions="Rewrite \\"this\\".\\nKeep\\ttabs \\u007f"')
  assert.equal(a.at(-1), 'Follow the developer instructions for the text provided on stdin.')
  for (const kv of ['web_search="disabled"', 'features.shell_tool=false', 'features.unified_exec=false', 'approval_policy="never"', 'project_doc_max_bytes=0', 'history.persistence="none"'])
    assert.equal(a[a.indexOf(kv) - 1], '-c')
  const m = codexArgs('gpt-6.1-terra', '', '/w', 's')
  assert.equal(m[m.indexOf('-m') + 1], 'gpt-6.1-terra')
  assert.ok(m.includes('--ignore-rules'), 'no help text: everything kept')
})

test('login status maps to fixed notes, never echoing CLI output', () => {
  assert.deepEqual(codexLogin(0, 'Logged in using ChatGPT\n'), { loggedIn: true, note: 'Signed in · ChatGPT' })
  assert.deepEqual(codexLogin(0, 'Logged in using an API key - sk-proj-***ABCD\n'), { loggedIn: true, note: 'API key' })
  assert.deepEqual(codexLogin(1, 'Not logged in'), { loggedIn: false, note: 'Not signed in' })
})

test('args fail closed without --ignore-user-config; unknown flags ask for an update', () => {
  assert.throws(() => codexArgs('default', '  --json\n  --ephemeral', '/w', 's'), { message: 'Update Codex to use it here' })
  assert.throws(() => codexStream('default').finish(2, "error: unexpected argument '--ignore-user-config' found\n"), { message: 'Update Codex to use it here' })
})

test('any tool item stops the stream', () => {
  for (const type of ['command_execution', 'mcp_tool_call', 'file_change', 'web_search'])
    for (const ev of ['item.started', 'item.completed'])
      assert.throws(() => codexStream('default').line(j({ type: ev, item: { id: 'i', type } })), /stopped for safety/, `${ev} ${type}`)
  assert.doesNotThrow(() => codexStream('default').line(j({ type: 'item.completed', item: { type: 'reasoning', text: 'x' } })))
})
