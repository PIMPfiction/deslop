import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { TimeoutError, lineSplitter, quoteCmdArg, runCli, spawnSpec } from '../../src/main/providers/run.ts'
import { gone, tempDir, writeFake } from './helpers.ts'

test('lineSplitter joins partial chunks, drops blank lines, strips CR', () => {
  const lines: string[] = []
  const s = lineSplitter((l) => lines.push(l))
  s.push('{"a":')
  s.push('1}\r\n\n{"b"')
  s.push(':2}\nnoise\n{"c":3}')
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', 'noise'])
  s.end()
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', 'noise', '{"c":3}'])
})

test('cmd.exe quoting escapes metacharacters, quotes and trailing backslashes', () => {
  assert.equal(quoteCmdArg('a b', false), '^"a^ b^"')
  assert.equal(quoteCmdArg('say "hi" & exit', false), '^"say^ \\^"hi\\^"^ ^&^ exit^"')
  assert.equal(quoteCmdArg('C:\\dir\\', false), '^"C:\\dir\\\\^"')
  assert.equal(quoteCmdArg('100%', true), '^^^"100^^^%^^^"')
  assert.equal(quoteCmdArg('', false), '^"^"')
})

test('spawnSpec routes .cmd shims through cmd.exe only on Windows', () => {
  assert.deepEqual(spawnSpec('/usr/bin/claude', ['-p']), { file: '/usr/bin/claude', args: ['-p'], verbatim: false })
  assert.deepEqual(spawnSpec('C:\\x\\claude.exe', ['-p'], 'win32'), { file: 'C:\\x\\claude.exe', args: ['-p'], verbatim: false })
  const s = spawnSpec('C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd', ['exec', 'a b'], 'win32', 'C:\\Windows\\system32\\cmd.exe')
  assert.equal(s.file, 'C:\\Windows\\system32\\cmd.exe')
  assert.equal(s.verbatim, true)
  assert.deepEqual(s.args.slice(0, 3), ['/d', '/s', '/c'])
  assert.equal(s.args[3], '"^"C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd^" ^^^"exec^^^" ^^^"a^^^ b^^^""')
})

test('runCli collects stdout and stderr and reports the exit code', async () => {
  const r = await runCli({ bin: process.execPath, args: ['-e', 'process.stdin.pipe(process.stdout); console.error("warn")'], stdin: 'héllo' })
  assert.deepEqual(r, { code: 0, stdout: 'héllo', stderr: 'warn\n' })
})

test('a throwing line consumer fails the run without crashing', async () => {
  const boom = (): never => {
    throw new Error('consumer failed')
  }
  await assert.rejects(runCli({ bin: process.execPath, args: ['-e', 'console.log("a"); setTimeout(() => {}, 30000)'], onLine: boom }), /consumer failed/)
  await assert.rejects(runCli({ bin: process.execPath, args: ['-e', 'process.stdout.write("no newline")'], onLine: boom }), /consumer failed/)
})

test('runCli settles when the CLI exits while a grandchild still holds stdout', async () => {
  const script = `const g = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); console.log(JSON.stringify(g.pid)); process.exit(3)`
  const lines: string[] = []
  const started = Date.now()
  const r = await runCli({ bin: process.execPath, args: ['-e', script], onLine: (l) => lines.push(l), timeoutMs: 10_000 })
  assert.equal(r.code, 3)
  assert.ok(Date.now() - started < 5000, 'did not wait for the grandchild')
  const pid = JSON.parse(lines[0])
  process.kill(pid)
  await gone(pid)
})

test('runCli rejects with ENOENT for a missing binary', async () => {
  await assert.rejects(runCli({ bin: '/nonexistent/claude', args: [] }), /ENOENT/)
})

for (const how of ['abort', 'timeout'] as const) {
  test(`runCli ${how} kills the process tree`, async () => {
    const dir = await tempDir('run')
    const bin = await writeFake(dir, 'claude')
    const pids = join(dir, 'pids.json')
    const ac = new AbortController()
    const run = runCli({ bin, args: ['-p'], env: { ...process.env, FAKE_MODE: 'hang', FAKE_PIDS: pids }, signal: ac.signal, timeoutMs: how === 'timeout' ? 800 : 60_000 })
    let ids: number[] = []
    while (!ids.length) {
      await new Promise((r) => setTimeout(r, 50))
      ids = await readFile(pids, 'utf8').then(JSON.parse, () => [])
    }
    if (how === 'abort') ac.abort(new Error('stop'))
    await assert.rejects(run, how === 'abort' ? /stop/ : TimeoutError)
    for (const pid of ids) await gone(pid)
  })
}

test('runCli rejects immediately when already aborted', async () => {
  await assert.rejects(runCli({ bin: process.execPath, args: ['-v'], signal: AbortSignal.abort(new Error('early')) }), /early/)
})
