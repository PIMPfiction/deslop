import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type { UpdateState } from '@shared/types'
import {
  canInstall,
  createUpdater,
  describeError,
  parseUpdateConfig,
  reduce,
  releaseUrl,
  type AutoUpdater,
  type UpdaterDeps
} from '../src/main/updater.ts'

const base: UpdateState = { status: 'idle', current: '1.0.0', latest: null, progress: 0, canInstall: true, url: null }

class FakeUpdater extends EventEmitter implements AutoUpdater {
  autoDownload = true
  autoInstallOnAppQuit = true
  logger: unknown = console
  result: unknown = { isUpdateAvailable: true, updateInfo: { version: '1.2.0' } }
  checkError: Error | null = null
  downloadError: Error | null = null
  checks = 0
  installed = 0

  async checkForUpdates(): Promise<unknown> {
    this.checks++
    if (this.checkError) {
      this.emit('error', this.checkError)
      throw this.checkError
    }
    return this.result
  }
  async downloadUpdate(): Promise<unknown> {
    if (this.downloadError) throw this.downloadError
    this.emit('download-progress', { percent: 50 })
    this.emit('update-downloaded', { version: '1.2.0' })
    return []
  }
  quitAndInstall(): void {
    this.installed++
  }
}

function setup(over: Partial<UpdaterDeps> = {}) {
  const fake = new FakeUpdater()
  const updater = createUpdater({
    version: '1.0.0',
    packaged: true,
    platform: 'win32',
    appImage: false,
    signed: async () => false,
    repo: async () => ({ owner: 'acme', repo: 'deslop' }),
    load: async () => fake,
    ...over
  })
  const states: UpdateState[] = []
  updater.on('change', (s) => states.push(s))
  return { fake, updater, states }
}

test('reduce: each event sets status, progress and clears errors', () => {
  const failed = reduce(base, { type: 'error', message: 'x' })
  assert.equal(failed.status, 'error')
  assert.equal(failed.error, 'x')
  const checking = reduce(failed, { type: 'checking' })
  assert.equal(checking.status, 'checking')
  assert.equal('error' in checking, false)
  assert.deepEqual(reduce(base, { type: 'available', version: '2.0.0' }), { ...base, status: 'available', latest: '2.0.0' })
  assert.equal(reduce(base, { type: 'progress', percent: 42 }).progress, 0.42)
  assert.equal(reduce(base, { type: 'progress', percent: 140 }).progress, 1)
  assert.deepEqual(reduce(base, { type: 'downloaded', version: '2.0.0' }), { ...base, status: 'ready', latest: '2.0.0', progress: 1 })
  assert.equal(reduce({ ...base, latest: '2.0.0' }, { type: 'none' }).latest, null)
  assert.equal(reduce(failed, { type: 'quiet' }).status, 'idle')
  assert.equal(reduce(failed, { type: 'quiet' }).error, undefined)
})

test('canInstall: unsigned macOS, non-AppImage Linux and dev builds cannot replace themselves', () => {
  const c = (o: Partial<Parameters<typeof canInstall>[0]>) => canInstall({ packaged: true, platform: 'win32', appImage: false, signed: false, ...o })
  assert.equal(c({}), true)
  assert.equal(c({ packaged: false }), false)
  assert.equal(c({ platform: 'darwin' }), false)
  assert.equal(c({ platform: 'darwin', signed: true }), true)
  assert.equal(c({ platform: 'linux' }), false)
  assert.equal(c({ platform: 'linux', appImage: true }), true)
})

test('releaseUrl and parseUpdateConfig', () => {
  assert.equal(releaseUrl(null, '1.0.0'), null)
  assert.equal(releaseUrl({ owner: 'acme', repo: 'deslop' }, '1.2.0'), 'https://github.com/acme/deslop/releases/tag/v1.2.0')
  assert.equal(releaseUrl({ owner: 'acme', repo: 'deslop' }, null), 'https://github.com/acme/deslop/releases/latest')
  const yml = 'owner: acme\nrepo: "deslop"\nprovider: github\nreleaseType: draft\nupdaterCacheDirName: deslop-updater\n'
  assert.deepEqual(parseUpdateConfig(yml), { owner: 'acme', repo: 'deslop' })
  assert.equal(parseUpdateConfig('provider: generic\nurl: https://example.com\n'), null)
  assert.equal(parseUpdateConfig('provider: github\nowner: acme\n'), null)
  assert.equal(parseUpdateConfig('provider: github\nowner: ../x\nrepo: y\n'), null)
})

test('describeError keeps messages short and readable', () => {
  assert.equal(describeError(new Error('net::ERR_INTERNET_DISCONNECTED')), 'No connection to GitHub')
  assert.equal(describeError(new Error('HttpError: 404 \nNot Found')), 'No release found')
  assert.equal(describeError(new Error('first line\nstack')), 'first line')
  assert.ok(describeError('x'.repeat(500)).length <= 120)
})

test('check → download → install', async () => {
  const { fake, updater, states } = setup()
  const s = await updater.check()
  assert.equal(fake.autoDownload, false)
  assert.equal(s.status, 'available')
  assert.equal(s.latest, '1.2.0')
  assert.equal(s.canInstall, true)
  assert.equal(s.url, 'https://github.com/acme/deslop/releases/tag/v1.2.0')
  assert.ok(states.some((x) => x.status === 'checking'))
  await updater.download()
  assert.ok(states.some((x) => x.status === 'downloading' && x.progress === 0.5))
  assert.equal(updater.get().status, 'ready')
  await updater.install()
  assert.equal(fake.installed, 1)
})

test('no update available', async () => {
  const { fake, updater } = setup()
  fake.result = { isUpdateAvailable: false, updateInfo: { version: '1.0.0' } }
  assert.equal((await updater.check()).status, 'none')
})

test('an inactive updater (null check result) is reported, not taken as "no update"', async () => {
  const { fake, updater } = setup()
  fake.result = null
  assert.equal((await updater.check()).error, 'Updates are not available for this build')
})

test('a manual check joining the quiet launch check still reports its failure', async () => {
  const { fake, updater } = setup()
  fake.checkError = new Error('HttpError: 404')
  const [quiet, manual] = await Promise.all([updater.check(false), updater.check()])
  assert.equal(fake.checks, 1)
  assert.equal(manual.status, 'error')
  assert.equal(manual.error, 'No release found')
  assert.equal(quiet.status, 'idle')
  assert.equal(updater.get().status, 'error')
})

test('no GitHub feed in app-update.yml: electron-updater is never loaded, launch checks stay quiet', async () => {
  let loaded = false
  const { updater } = setup({ repo: async () => null, load: async () => ((loaded = true), null) })
  assert.equal((await updater.check(false)).status, 'idle')
  const s = await updater.check()
  assert.equal(loaded, false)
  assert.equal(s.canInstall, false)
  assert.equal(s.error, 'Updates are not available for this build')
})

test('concurrent checks share one request', async () => {
  const { fake, updater } = setup()
  await Promise.all([updater.check(), updater.check()])
  assert.equal(fake.checks, 1)
})

test('errors never reject: manual checks report them, launch checks stay quiet', async () => {
  const { fake, updater } = setup()
  fake.checkError = new Error('getaddrinfo ENOTFOUND api.github.com')
  const manual = await updater.check()
  assert.equal(manual.status, 'error')
  assert.equal(manual.error, 'No connection to GitHub')
  const quiet = await updater.check(false)
  assert.equal(quiet.status, 'idle')
  assert.equal(quiet.error, undefined)
})

test('a failed download becomes an error state', async () => {
  const { fake, updater } = setup()
  await updater.check()
  fake.downloadError = new Error('sha512 checksum mismatch')
  await updater.download()
  assert.equal(updater.get().status, 'error')
  assert.equal(updater.get().error, 'The download failed verification')
})

test('unsigned macOS build: checks and links the release page but never downloads', async () => {
  const { fake, updater } = setup({ platform: 'darwin', signed: async () => false })
  const s = await updater.check()
  assert.equal(s.status, 'available')
  assert.equal(s.canInstall, false)
  assert.equal(fake.autoInstallOnAppQuit, false)
  assert.equal(s.url, 'https://github.com/acme/deslop/releases/tag/v1.2.0')
  let downloaded = false
  fake.downloadUpdate = async () => (downloaded = true)
  await updater.download()
  assert.equal(downloaded, false)
})

test('development builds and unsupported packages do not touch electron-updater', async () => {
  let loaded = false
  const dev = setup({ packaged: false, load: async () => ((loaded = true), null) })
  const s = await dev.updater.check()
  assert.equal(loaded, false)
  assert.equal(s.status, 'error')
  assert.equal(s.canInstall, false)
  assert.equal((await dev.updater.check(false)).status, 'error') // a quiet check does not change the state

  const none = setup({ load: async () => null, repo: async () => null })
  const t = await none.updater.check()
  assert.equal(t.status, 'error')
  assert.equal(t.canInstall, false)
  assert.equal(t.url, null)
})
