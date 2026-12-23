import assert from 'node:assert/strict'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { type Probe, envFor, findBinary, hasFlag, resolveShim, systemProbe } from '../../src/main/providers/detect.ts'
import { tempDir } from './helpers.ts'

const posixOnly = { skip: process.platform === 'win32' && 'POSIX only' }

async function touch(path: string, exec = true): Promise<string> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, '#!/bin/sh\n')
  await chmod(path, exec ? 0o755 : 0o644)
  return path
}

async function inDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const cwd = process.cwd()
  process.chdir(dir)
  try {
    return await fn()
  } finally {
    process.chdir(cwd)
  }
}

// No machine-wide directories by default: the host's own Homebrew installs must not leak into the tests.
function probe(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = 'darwin', shell: string | null = null, systemDirs: string[] = []): Probe & { shellCalls: number } {
  const p = { ...systemProbe(env, home, platform), systemDirs, shellCalls: 0 }
  p.loginShell = async () => {
    p.shellCalls++
    return shell
  }
  return p
}

test('PATH first, then known locations; relative PATH entries are ignored', async () => {
  const home = await tempDir('home')
  const onPath = await touch(join(home, 'custom', 'bin', 'claude'))
  const local = await touch(join(home, '.local', 'bin', 'claude'))
  assert.equal(await findBinary('claude', probe(home, { PATH: `/nonexistent:${dirname(onPath)}/../bin` })), onPath)
  assert.equal(await findBinary('claude', probe(home, { PATH: '/nonexistent' })), local)
  // A relative entry would be checked against our cwd but resolved against the child's: never use it.
  const rel = await tempDir('rel')
  await touch(join(rel, 'bin', 'codex'))
  assert.equal(await inDir(rel, () => findBinary('codex', probe(home, { PATH: 'bin:./bin' }))), null)
})

test('non-executable files are skipped; nvm versions are tried newest first', posixOnly, async () => {
  const home = await tempDir('home')
  await touch(join(home, '.local', 'bin', 'codex'), false)
  await touch(join(home, '.nvm', 'versions', 'node', 'v9.11.2', 'bin', 'codex'))
  const newest = await touch(join(home, '.nvm', 'versions', 'node', 'v22.3.0', 'bin', 'codex'))
  await touch(join(home, '.nvm', 'versions', 'node', 'v18.20.4', 'bin', 'codex'))
  assert.equal(await findBinary('codex', probe(home, {})), newest)
})

test('fnm on macOS and the old ~/.claude/local install are found', async () => {
  const home = await tempDir('home')
  const fnm = await touch(join(home, 'Library', 'Application Support', 'fnm', 'node-versions', 'v20.1.0', 'installation', 'bin', 'codex'))
  assert.equal(await findBinary('codex', probe(home, {})), fnm)
  const legacy = await touch(join(home, '.claude', 'local', 'claude'))
  assert.equal(await findBinary('claude', probe(home, {}, 'linux')), legacy)
})

test('machine-wide directories come after ~/.local/bin and before version managers', posixOnly, async () => {
  const home = await tempDir('home')
  const sys = await tempDir('sys')
  await touch(join(home, '.nvm', 'versions', 'node', 'v22.3.0', 'bin', 'codex'))
  const brew = await touch(join(sys, 'codex'))
  assert.equal(await findBinary('codex', probe(home, {}, 'darwin', null, [sys])), brew)
  const local = await touch(join(home, '.local', 'bin', 'codex'))
  assert.equal(await findBinary('codex', probe(home, {}, 'darwin', null, [sys])), local)
  assert.deepEqual(systemProbe({}, home, 'darwin').systemDirs, ['/opt/homebrew/bin', '/usr/local/bin'])
})

test('login shell is the last resort, and its answer must exist', async () => {
  const home = await tempDir('home')
  const bin = await touch(join(home, 'weird', 'place', 'claude'))
  const p = probe(home, { PATH: '' }, 'darwin', bin)
  assert.equal(await findBinary('claude', p), bin)
  assert.equal(p.shellCalls, 1)
  assert.equal(await findBinary('claude', probe(home, {}, 'darwin', join(home, 'gone'))), null)
  const found = await touch(join(home, '.local', 'bin', 'codex'))
  const q = probe(home, {}, 'darwin', bin)
  assert.equal(await findBinary('codex', q), found)
  assert.equal(q.shellCalls, 0)
})

test('Windows: PATH extensions, known locations, npm shim resolved to the vendored exe', async () => {
  const home = await tempDir('win')
  const env = { USERPROFILE: home, LOCALAPPDATA: join(home, 'Local'), APPDATA: join(home, 'Roaming'), Path: join(home, 'tools') }
  const claudeExe = await touch(join(home, '.local', 'bin', 'claude.exe'))
  assert.equal(await findBinary('claude', probe(home, env, 'win32')), claudeExe)
  const onPath = await touch(join(home, 'tools', 'claude.cmd'))
  assert.equal(await findBinary('claude', probe(home, env, 'win32')), onPath, 'unresolvable shim is used as is')

  const shim = await touch(join(home, 'Roaming', 'npm', 'codex.cmd'))
  await writeFile(shim, '@ECHO off\r\nSET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n')
  const exe = await touch(join(home, 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'vendor', 'x86_64-pc-windows-msvc', 'codex', 'codex.exe'))
  assert.equal(await resolveShim(shim, 'codex'), exe)
  assert.equal(await findBinary('codex', probe(home, env, 'win32')), exe)
  const installer = await touch(join(home, 'Local', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'))
  assert.equal(await findBinary('codex', probe(home, env, 'win32')), installer, 'native installer before npm')
})

test('envFor puts the binary directory first on PATH', () => {
  assert.equal(envFor('/Users/me/.nvm/versions/node/v22.1.0/bin/claude', { PATH: '/usr/bin' }, 'darwin').PATH, '/Users/me/.nvm/versions/node/v22.1.0/bin:/usr/bin')
  assert.equal(envFor('C:\\npm\\codex.cmd', { Path: 'C:\\Windows' }, 'win32').Path, 'C:\\npm;C:\\Windows')
})

test('hasFlag matches whole flags only', () => {
  const help = '  --system-prompt-snapshot <on|off>\n  --disallowedTools, --disallowed-tools <tools...>\n  --tools <tools...>'
  assert.equal(hasFlag(help, '--tools'), true)
  assert.equal(hasFlag(help, '--disallowed-tools'), true)
  assert.equal(hasFlag(help, '--system-prompt'), false)
  assert.equal(hasFlag('', '--anything'), true)
})
