import assert from 'node:assert/strict'
import test from 'node:test'
import * as arg from '../src/main/args.ts'

const bad = (fn: () => unknown) => assert.throws(fn, arg.ArgError)
const abs = process.platform === 'win32' ? 'C:\\docs\\a.pdf' : '/docs/a.pdf'

test('enums and ids', () => {
  assert.deepEqual(arg.componentIds(['runtime', 'rewriter']), ['runtime', 'rewriter'])
  bad(() => arg.componentIds(['runtime', 'nope']))
  bad(() => arg.componentIds('runtime'))
  bad(() => arg.componentIds(Array(5).fill('runtime')))
  assert.equal(arg.providerId('codex'), 'codex')
  bad(() => arg.providerId('gemini'))
  assert.equal(arg.shortId('3f2c-ab_1'), '3f2c-ab_1')
  bad(() => arg.shortId('../etc/passwd'))
  bad(() => arg.shortId(''))
  bad(() => arg.name('   ', 'model'))
  bad(() => arg.name(42, 'model'))
})

test('job input: text required and capped, blocks checked', () => {
  assert.deepEqual(arg.jobInput({ text: 'Hi', preset: 'email' }), { text: 'Hi', preset: 'email' })
  const withBlocks = arg.jobInput({ text: 'T\n\nBody', preset: 'essay', blocks: [{ kind: 'title', text: 'T' }, { kind: 'paragraph', text: 'Body', extra: 1 }] })
  assert.deepEqual(withBlocks.blocks, [{ kind: 'title', text: 'T' }, { kind: 'paragraph', text: 'Body' }])
  bad(() => arg.jobInput({ text: '  ', preset: 'email' }))
  bad(() => arg.jobInput({ text: 'x', preset: 'poem' }))
  bad(() => arg.jobInput({ text: 'x'.repeat(arg.MAX_TEXT + 1), preset: 'general' }))
  bad(() => arg.jobInput({ text: 'x', preset: 'general', blocks: [{ kind: 'script', text: 'x' }] }))
  bad(() => arg.jobInput(null))
})

test('deslop options are rejected, not clamped', () => {
  const ok = { preset: 'cv', scope: 'all', target: 'pg41', rounds: 5, candidates: 4 }
  // A rewriter cannot be chosen: an old client's `provider` is dropped like any other extra field.
  assert.deepEqual(arg.deslopOptions({ ...ok, junk: true, provider: 'claude' }), ok)
  bad(() => arg.deslopOptions({ ...ok, rounds: 6 }))
  bad(() => arg.deslopOptions({ ...ok, rounds: 2.5 }))
  bad(() => arg.deslopOptions({ ...ok, candidates: 0 }))
  bad(() => arg.deslopOptions({ ...ok, scope: 'some' }))
})

test('a request to write names a CLI writer, never the local model', () => {
  const ok = { prompt: 'Write an email to Anna.', preset: 'email', writer: 'codex' }
  assert.deepEqual(arg.generateRequest({ ...ok, junk: 1 }), ok)
  bad(() => arg.generateRequest({ ...ok, writer: 'local' }))
  bad(() => arg.generateRequest({ ...ok, writer: 'gemini' }))
  bad(() => arg.generateRequest({ ...ok, prompt: '   ' }))
  bad(() => arg.generateRequest({ ...ok, prompt: 'x'.repeat(20_001) }))
  bad(() => arg.generateRequest({ ...ok, preset: 'novel' }))
  bad(() => arg.generateRequest(null))
})

test('paths must be absolute strings', () => {
  assert.deepEqual(arg.paths([abs]), [abs])
  bad(() => arg.paths(['relative/a.pdf']))
  bad(() => arg.paths(['\\\\attacker\\share\\a.pdf']))
  bad(() => arg.paths(['//attacker/share/a.pdf']))
  bad(() => arg.paths([`${abs}\0.txt`]))
  bad(() => arg.paths([1]))
  bad(() => arg.paths(Array(101).fill(abs)))
})

test('export args and file names', () => {
  assert.deepEqual(arg.exportArgs({ format: 'docx', name: 'My CV', text: 'x' }), { format: 'docx', name: 'My CV', text: 'x' })
  bad(() => arg.exportArgs({ format: 'exe', name: 'a', text: 'x' }))
  assert.equal(arg.safeFileName('../../etc/passwd'), 'etc passwd')
  assert.equal(arg.safeFileName('a:b*c?"d<e>f|g'), 'a b c d e f g')
  assert.equal(arg.safeFileName('...'), 'Untitled')
  assert.equal(arg.safeFileName('x'.repeat(300)).length, 120)
})

test('chats and urls', () => {
  const c = { id: 'abc', title: 'T', updatedAt: 1, messages: [] }
  assert.equal(arg.chat(c), c)
  bad(() => arg.chat({ ...c, id: 'a/b' }))
  bad(() => arg.chat({ ...c, messages: {} }))
  bad(() => arg.chat({ ...c, updatedAt: Number.NaN }))
  assert.equal(arg.externalUrl('https://huggingface.co/ecogpt'), 'https://huggingface.co/ecogpt')
  assert.equal(arg.externalUrl('https://www.ecogpt.com/'), 'https://www.ecogpt.com/')
  assert.equal(arg.externalUrl('https://github.com/acme/deslop/releases/latest'), 'https://github.com/acme/deslop/releases/latest')
  for (const u of ['http://github.com', 'https://evil.com', 'https://github.com.evil.com', 'file:///etc/passwd', 'javascript:alert(1)', 'https://user:pw@github.com', 42])
    assert.equal(arg.externalUrl(u), null, String(u))
  bad(() => arg.settingsPatch([]))
})
