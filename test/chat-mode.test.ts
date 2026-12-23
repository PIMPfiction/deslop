import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chatMode } from '../src/shared/chat-mode.ts'

const user = { role: 'user', text: 'hi', files: [] }
const result = (mode: string) => ({ role: 'result', mode, status: 'done' })

test('chat mode: Write beats Deslop beats Detect, whatever the order', () => {
  assert.equal(chatMode([user, result('detect')]), 'detect')
  assert.equal(chatMode([user, result('deslop')]), 'deslop')
  assert.equal(chatMode([user, result('detect'), result('deslop'), result('detect')]), 'deslop')
  // A Write chat's draft is followed by its own Deslop result: still Write.
  assert.equal(chatMode([user, result('write'), result('deslop')]), 'write')
  assert.equal(chatMode([user, result('deslop'), user, result('write'), result('deslop'), result('detect')]), 'write')
})

test('chat mode: none for an empty chat or one without results', () => {
  assert.equal(chatMode([]), undefined)
  assert.equal(chatMode([user]), undefined)
})

test('chat mode: malformed messages are skipped, never thrown on', () => {
  for (const v of [undefined, null, 'write', 42, {}, { length: 1, 0: result('write') }]) assert.equal(chatMode(v), undefined)
  assert.equal(chatMode([null, 7, 'x', [], { role: 'result' }, { role: 'result', mode: 'rewrite' }, { mode: 'write' }]), undefined)
  assert.equal(chatMode([{ role: 'user', mode: 'write' }, result('detect')]), 'detect')
  assert.equal(chatMode([null, { role: 'result', mode: 'WRITE' }, result('deslop')]), 'deslop')
})
