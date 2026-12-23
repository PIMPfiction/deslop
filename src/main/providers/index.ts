// The user's own installed agent CLIs as rewriters. Only the unmodified CLI is spawned, with the user's own environment;
// login state comes from the CLIs' own status commands and credentials are never touched.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import type { ProviderId, ProviderState } from '@shared/types'
import type { Providers, Rewriter } from '../contracts.ts'
import { CLAUDE_MODELS, claudeLogin, claudeRewriter } from './claude.ts'
import { CODEX_MODELS, codexLogin, codexRewriter } from './codex.ts'
import { type CliName, type Probe, cliHelp, cliVersion, envFor, findBinary, systemProbe } from './detect.ts'
import { runCli } from './run.ts'

export interface ProvidersDeps {
  /** Small JSON file for remembered model choices. */
  configFile: string
  /** An empty directory owned by the app, used as the CLIs' cwd. It keeps project-level context out (a project's
   *  CLAUDE.md / AGENTS.md / .mcp.json / project settings and hooks); it does not isolate user-level `~/.claude`
   *  config, CLAUDE.md files in its parent directories, user hooks or plugins — `--safe-mode`, when the installed
   *  Claude Code has it, turns those off too. */
  workDir: string
  /** 'local' provider state is supplied by the caller (it depends on the model manager). */
  local(): ProviderState
  env?: NodeJS.ProcessEnv
  /** Overrides filesystem/shell probing (tests). */
  probe?: Probe
}

interface Config {
  models?: Partial<Record<CliName, string>>
}

interface Cli {
  state: ProviderState
  bin: string | null
  env: NodeJS.ProcessEnv
  /** `--help` text of the subcommand the rewriter runs, for flag detection. */
  help: string
}

const SPEC = {
  claude: { name: 'Claude Code', models: CLAUDE_MODELS, fallback: 'sonnet', runHelp: ['--help'], signIn: 'run `claude` and /login' },
  codex: { name: 'Codex', models: CODEX_MODELS, fallback: 'default', runHelp: ['exec', '--help'], signIn: 'run `codex login`' }
} as const

const IDS: CliName[] = ['claude', 'codex']

export function createProviders(deps: ProvidersDeps): Providers {
  const baseEnv = deps.env ?? process.env
  let probe = deps.probe ?? cachedShell(systemProbe(baseEnv, homedir()))
  const detected = new Map<CliName, Promise<Cli>>()

  const readConfig = async (): Promise<Config> => {
    try {
      return JSON.parse(await readFile(deps.configFile, 'utf8')) as Config
    } catch {
      return {}
    }
  }

  async function detectOne(id: CliName): Promise<Cli> {
    const spec = SPEC[id]
    const saved = (await readConfig()).models?.[id]
    const model = saved && (spec.models as readonly string[]).includes(saved) ? saved : spec.fallback
    const state: ProviderState = { id, name: spec.name, available: false, loggedIn: null, version: null, models: [...spec.models], model }
    const bin = await findBinary(id, probe)
    if (!bin) return { state: { ...state, note: 'Not installed' }, bin: null, env: baseEnv, help: '' }
    const env = envFor(bin, baseEnv, probe.platform)
    const cwd = deps.workDir
    await mkdir(cwd, { recursive: true })
    const [version, topHelp] = await Promise.all([cliVersion(bin, env, cwd), cliHelp(bin, ['--help'], env, cwd)])
    if (!version) return { state: { ...state, note: 'Could not run' }, bin: null, env, help: '' }
    const help = id === 'claude' ? topHelp : await cliHelp(bin, [...spec.runHelp], env, cwd)
    // Only call the status subcommand when this version lists it; an unknown word could be taken as a prompt.
    const statusArgs = id === 'claude' ? ['auth', 'status'] : ['login', 'status']
    let login: { loggedIn: boolean | null; note?: string } = { loggedIn: null }
    if (new RegExp(`^ {2}${statusArgs[0]}\\b`, 'm').test(topHelp)) {
      try {
        const r = await runCli({ bin, args: statusArgs, env, cwd, timeoutMs: 15_000 })
        login = id === 'claude' ? claudeLogin(r.code, r.stdout) : codexLogin(r.code, r.stdout + r.stderr)
      } catch {
        // Leave as unknown.
      }
    }
    return { state: { ...state, available: true, version, ...login }, bin, env, help }
  }

  /** Cached per CLI; a failed detection is not cached. */
  const detect = (id: CliName): Promise<Cli> => {
    let p = detected.get(id)
    if (!p) {
      p = detectOne(id)
      detected.set(id, p)
      p.catch(() => detected.delete(id))
    }
    return p
  }

  const list = async (): Promise<ProviderState[]> => {
    const [claude, codex] = await Promise.all(IDS.map(detect))
    return [deps.local(), claude.state, codex.state]
  }

  return {
    list,
    async refresh() {
      detected.clear()
      if (!deps.probe) probe = cachedShell(systemProbe(baseEnv, homedir()))
      return list()
    },
    async setModel(id: ProviderId, model: string) {
      if (id === 'local') throw new Error('The local rewriter has a single model')
      if (!(SPEC[id].models as readonly string[]).includes(model)) throw new Error(`Unknown model "${model}"`)
      const config = await readConfig()
      config.models = { ...config.models, [id]: model }
      await mkdir(dirname(deps.configFile), { recursive: true })
      await writeFile(deps.configFile, JSON.stringify(config, null, 2))
      const cli = await detect(id)
      cli.state = { ...cli.state, model }
      return list()
    },
    async rewriter(id: Exclude<ProviderId, 'local'>): Promise<Rewriter> {
      let cli = await detect(id)
      // The user may have installed or signed in since the last detection: look once more before refusing.
      if (!cli.bin || cli.state.loggedIn === false) {
        detected.delete(id)
        cli = await detect(id)
      }
      const spec = SPEC[id]
      if (!cli.bin) throw new Error(cli.state.note === 'Not installed' ? `${spec.name} is not installed` : `${spec.name} could not be started`)
      if (cli.state.loggedIn === false) throw new Error(`${spec.name} is not signed in — ${spec.signIn}`)
      const o = { bin: cli.bin, model: cli.state.model ?? spec.fallback, help: cli.help, workDir: deps.workDir, env: cli.env }
      return id === 'claude' ? claudeRewriter(o) : codexRewriter(o)
    }
  }
}

/** One login-shell lookup per name per detection round: it is slow (rc files) and its answer rarely changes. */
function cachedShell(p: Probe): Probe {
  const cache = new Map<CliName, Promise<string | null>>()
  return { ...p, loginShell: (name) => cache.get(name) ?? (cache.set(name, p.loginShell(name)), cache.get(name)!) }
}
