// Browser-only stand-in for window.api (npm run dev:web). Loaded only when window.api is missing.
// Flags: ?setup=1 (nothing downloaded; first-run setup from its start, on every load)
//        ?setup=keep (the same, but remembering the step and that setup was finished, like the app)
//        ?setup=partial (the app was quit during the download) ?step=system (opens setup there)
//        ?norewriter=1 ?fail=1 (adapter download fails once)
//        System check: ?free=GB|unknown ?os=12.6|unknown (macOS version) ?chip=intel|rosetta|unknown ?gpu=none (no NVIDIA
//        card on Windows or Linux) ?glibc=2.31|unknown (Linux) ?cli=none|signedout|unknown; ?mem=8 is too small
//        ?joberror=1 ?mem=16 ?platform=win32|linux ?theme=dark ?demo=1 (seed chats)
//        ?codex=1 (Codex CLI installed)
//        ?lpm=on|off|unknown (macOS Low Power Mode as pmset reports it; default off)
//        ?slow=40 (rewrites stream N times slower, to reach the Low Power Mode tip after 45 s of rewriting;
//        ?slow=4 keeps a Deslop running long enough to queue a second and third send behind it)
//        ?usagedays=0|1|3|30|400 (that many days of token usage, repeatable, ignoring saved usage;
//        3 leaves today empty, 400 spans more than a year with gaps)
//        ?mcp=1 (an MCP client's job holds the models for 30 s after load; ?mcp=60 for 60 s): window jobs wait behind it
//        ?mcpcalls=... (MCP calls one after another, 1 s apart, comma separated, repeatable, and on top of ?mcp:
//        detect, deslop, fail, cancel (cancelled while it waits, so put it after another); e.g. ?mcpcalls=detect,deslop,fail.
//        ?mcpstep=N makes their stages N ms long, default 900). They wait for their turn like any job.
//        ?mcpother=has|wants (another Deslop process has, or waits for, the models)
//        ?engine=off|loading|ready|busy|error (the sidebar's engine status from the start, until a job or Unload changes it)
//        ?noupdate=1 (no update available; without it one is, so the sidebar shows its Update badge)
//        ?mcp and ?mcpcalls also turn the MCP server setting on
// Jobs run one at a time in FIFO order, like the main process's pipeline, and each gets `started` when its turn comes.

import { assess, HF_COMPONENTS, memoryBudget, META, rewriterInfo } from '../../main/models/catalog'
import {
  type GenerateRequest,
  DEFAULT_SETTINGS,
  type Analysis,
  type Api,
  type Block,
  type BlockKind,
  type Chat,
  type ComponentId,
  type ComponentState,
  type DeslopOptions,
  type EngineState,
  type ImportedFile,
  type JobEvent,
  type JobInput,
  type McpActivity,
  type ModelsState,
  type PresetId,
  type ProviderState,
  type Score,
  type Segment,
  type Settings,
  type SlotStatus,
  type SystemInfo,
  type UpdateState,
  type Variant,
  type Usage,
  type UsageDay,
  type UsageSource,
  type UsageSummary
} from '@shared/types'
import { chatMode } from '@shared/chat-mode'
import { createMcpActivity } from '../../main/mcp-activity'

const q = new URLSearchParams(location.search)
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const GB = 1e9
const MB = 1e6

function emitter<T>() {
  const subs = new Set<(v: T) => void>()
  return {
    on(cb: (v: T) => void) {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
    emit: (v: T) => subs.forEach((f) => f(v))
  }
}

const local = {
  get<T>(key: string, fallback: T): T {
    const v = localStorage.getItem(`mock.${key}`)
    return v ? (JSON.parse(v) as T) : fallback
  },
  set: (key: string, v: unknown) => localStorage.setItem(`mock.${key}`, JSON.stringify(v))
}

// ---------- Models ----------

const win = q.get('platform') === 'win32'
const linux = q.get('platform') === 'linux'
const ramGb = Number(q.get('mem') ?? (win || linux ? 32 : 36))
const intel = q.get('chip') === 'intel' || q.get('chip') === 'rosetta'
const nvidia = (win || linux) && q.get('gpu') !== 'none'
// Same formulas as main: the catalog module is pure (type-only imports), so the mock uses it directly.
const budgetGb = memoryBudget({ platform: win ? 'win32' : linux ? 'linux' : 'darwin', arch: win || linux || intel ? 'x64' : 'arm64', ramGb, vramGb: nvidia ? 12 : null })
const probed = (flag: string, value: string): string | null => (q.get(flag) === 'unknown' ? null : (q.get(flag) ?? value))
const macChip = q.get('chip') === 'intel' ? 'Intel(R) Core(TM) i7-9750H CPU @ 2.60GHz' : q.get('chip') === 'unknown' ? 'Unknown' : 'Apple M3 Pro'
const macOs = probed('os', '26.1')
const system: SystemInfo =
  win || linux
    ? {
        os: win ? 'Windows 11' : 'Ubuntu 24.04.1 LTS',
        glibc: linux ? probed('glibc', '2.39') : null,
        chip: 'AMD Ryzen 7 7800X3D',
        cores: 8,
        memGb: ramGb,
        gpu: nvidia ? 'NVIDIA GeForce RTX 4070' : null,
        gpuMemGb: nvidia ? 12 : null,
        budgetGb,
        backend: nvidia ? 'CUDA' : 'CPU'
      }
    : {
        os: macOs ? `macOS ${macOs}` : 'macOS',
        glibc: null,
        chip: macChip,
        cores: 12,
        memGb: ramGb,
        gpu: intel || macChip === 'Unknown' ? null : macChip,
        gpuMemGb: null,
        budgetGb,
        backend: intel ? 'CPU' : 'Metal'
      }

const catalogOf = (id: ComponentId) => HF_COMPONENTS.find((c) => c.id === id)!

/** Variants with sizes, fit and the recommendation, as main's ModelManager.rebuild() computes them. */
function assessed(id: ComponentId, detectorGb: number): Variant[] {
  const c = catalogOf(id)
  const bytes = new Map(c.variants.map((v) => [v.id, v.files.reduce((n, f) => n + f.bytes, 0)]))
  const a = assess(c, bytes, budgetGb, detectorGb)
  return c.variants.map((v, i) => ({
    id: v.id,
    label: v.label,
    ...(v.name ? { name: v.name } : {}),
    bytes: bytes.get(v.id)!,
    minMemGb: a[i].minMemGb,
    recommended: a[i].recommended,
    fit: a[i].fit,
    ...(v.group ? { group: v.group } : {})
  }))
}

const runtimeBuild: Variant = win
  ? { id: 'win-cuda-x64', label: 'Windows x64 · CUDA', bytes: 162 * MB, minMemGb: 0, recommended: true, fit: 'fits' }
  : { id: 'macos-arm64', label: 'macOS arm64 · Metal', bytes: 31 * MB, minMemGb: 0, recommended: true, fit: 'fits' }

const setup = q.has('setup')
// Read before the app's store is: this module loads first.
if (setup && q.get('setup') !== 'keep') for (const key of ['setup-done', 'setup-step', 'setup-selection']) localStorage.removeItem(key)
if (q.has('step')) localStorage.setItem('setup-step', q.get('step')!)

function comp(id: ComponentId, variants: Variant[], ready: boolean): ComponentState {
  const v = variants.find((x) => x.recommended) ?? variants[0]
  const repo = id === 'runtime' ? 'ggml-org/llama.cpp' : catalogOf(id).variants.find((x) => x.id === v.id)!.repo
  return {
    id,
    ...META[id],
    source: repo,
    url: id === 'runtime' ? 'https://github.com/ggml-org/llama.cpp' : `https://huggingface.co/${repo}`,
    variants,
    variantId: v.id,
    bytesTotal: v.bytes,
    bytesDone: ready ? v.bytes : 0,
    speed: 0,
    status: ready ? 'ready' : 'missing'
  }
}

const baseVariants = assessed('detector-base', 0)
/** minMemGb of the selected detector base (its recommended quant until one is chosen). */
const detectorGb = (): number => {
  const base = models.components.find((c) => c.id === 'detector-base')
  return (base?.variants ?? baseVariants).find((v) => (base ? v.id === base.variantId : v.recommended))?.minMemGb ?? 0
}

const models: ModelsState = {
  dir: win ? 'C:\\Users\\me\\AppData\\Roaming\\Deslop\\models' : '~/Library/Application Support/Deslop/models',
  freeBytes: q.get('free') === 'unknown' ? null : Number(q.get('free') ?? 412) * GB,
  memGb: ramGb,
  system,
  detectorReady: false,
  rewriterReady: false,
  components: []
}
models.components = [
  comp('runtime', [runtimeBuild], !setup),
  comp('detector-base', baseVariants, !setup),
  comp('detector-adapter', assessed('detector-adapter', 0), !setup),
  comp('rewriter', assessed('rewriter', detectorGb()), !setup && !q.has('norewriter'))
]

// Quit while downloading: the runtime is in, the base model is partly there, the rest never started.
if (q.get('setup') === 'partial') {
  const [runtime, base] = models.components
  Object.assign(runtime, { status: 'ready', bytesDone: runtime.bytesTotal })
  Object.assign(base, { status: 'paused', bytesDone: Math.round(base.bytesTotal * 0.42) })
}

const modelsChanged = emitter<ModelsState>()
const failed = new Set<ComponentId>()

function publishModels(): void {
  const ready = (id: ComponentId) => models.components.find((c) => c.id === id)!.status === 'ready'
  models.detectorReady = ready('runtime') && ready('detector-base') && ready('detector-adapter')
  models.rewriterReady = ready('rewriter')
  modelsChanged.emit(structuredClone(models))
}
publishModels()

const byId = (id: ComponentId) => models.components.find((c) => c.id === id)!

/** Variant files already on disk, per component. */
const onDisk = new Map<ComponentId, Set<string | null>>(models.components.map((c) => [c.id, new Set(c.status === 'ready' ? [c.variantId] : [])]))

async function finishComponent(c: ComponentState): Promise<void> {
  c.status = 'verifying'
  c.speed = 0
  publishModels()
  await wait(900)
  if (c.id === 'runtime' || c.id === 'detector-adapter') {
    c.status = 'preparing'
    publishModels()
    await wait(1100)
  }
  c.status = 'ready'
  onDisk.get(c.id)!.add(c.variantId)
  publishModels()
}

setInterval(() => {
  if (models.components.some((c) => c.status === 'downloading')) {
    const c = models.components.find((c) => c.status === 'downloading')!
    c.speed = (38 + Math.random() * 24) * MB
    c.bytesDone = Math.min(c.bytesTotal, c.bytesDone + Math.max(c.bytesTotal / 40, 4 * MB))
    if (q.has('fail') && c.id === 'detector-adapter' && !failed.has(c.id) && c.bytesDone > c.bytesTotal * 0.4) {
      failed.add(c.id)
      c.status = 'error'
      c.speed = 0
      c.error = 'Connection reset by huggingface.co'
    } else if (c.bytesDone >= c.bytesTotal) void finishComponent(c)
    publishModels()
    return
  }
  const next = models.components.find((c) => c.status === 'queued')
  if (next) {
    next.status = 'downloading'
    publishModels()
  }
}, 220)

// ---------- Engine ----------

const backend = q.get('platform') === 'win32' ? 'CUDA' : 'Metal'
const engine: EngineState = { detector: 'off', rewriter: 'off', backend: null }
const engineFlag = q.get('engine') as SlotStatus | null
if (engineFlag && engineFlag !== 'off') {
  Object.assign(engine, { detector: engineFlag, backend })
  if (engineFlag === 'error') engine.error = 'Not enough memory to load the model.'
}
const engineChanged = emitter<EngineState>()
const setEngine = (patch: Partial<EngineState>) => {
  Object.assign(engine, patch)
  engineChanged.emit({ ...engine })
}

// ---------- Settings, providers, usage ----------

let settings: Settings = { ...DEFAULT_SETTINGS, ...local.get<Partial<Settings>>('settings', {}) }
settings.deslop = { ...DEFAULT_SETTINGS.deslop, ...settings.deslop }
if (q.get('theme')) settings.theme = q.get('theme') as Settings['theme']
if (q.has('mcp') || q.has('mcpcalls')) settings.mcp = true

const providerModels: Record<string, string | null> = { claude: 'claude-sonnet-5-5', codex: null, local: null }

function providers(): ProviderState[] {
  const rw = byId('rewriter')
  const v = catalogOf('rewriter').variants.find((x) => x.id === rw.variantId)
  const label = v?.label ?? 'EcoHuman'
  if (q.get('cli') === 'unknown') return []
  return [
    { id: 'local', name: 'EcoHuman', available: models.rewriterReady, loggedIn: null, version: null, models: [label], model: label, modelName: v && rewriterInfo(v).name, note: models.rewriterReady ? undefined : 'Not downloaded' },
    q.get('cli') === 'none'
      ? { id: 'claude', name: 'Claude Code', available: false, loggedIn: null, version: null, models: [], model: null, note: 'Not installed' }
      : { id: 'claude', name: 'Claude Code', available: true, loggedIn: q.get('cli') !== 'signedout', version: '2.4.0', models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'], model: providerModels.claude },
    q.has('codex')
      ? { id: 'codex', name: 'Codex', available: true, loggedIn: true, version: '0.98.0', models: ['default'], model: 'default' }
      : { id: 'codex', name: 'Codex', available: false, loggedIn: null, version: null, models: [], model: null, note: 'Not installed' }
  ]
}

const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const usageChanged = emitter<UsageSummary>()

function seedUsage(): UsageDay[] {
  const days: UsageDay[] = []
  for (let i = 29; i >= 0; i--) {
    const d = new Date(Date.now() - i * 864e5)
    if (Math.random() < 0.3) continue
    const k = 0.4 + Math.random()
    const usage: Usage[] = [mkUsage('ecoslop', 'EcoSlop-9B · Q4_K_M', Math.round(6 * k), Math.round(18000 * k), 0)]
    if (Math.random() < 0.7) usage.push(mkUsage('ecohuman', 'Mini 9B · Q4_K_M', Math.round(9 * k), Math.round(7000 * k), Math.round(6500 * k)))
    if (Math.random() < 0.4) usage.push(mkUsage('claude', 'claude-sonnet-5-5', Math.round(4 * k), Math.round(9000 * k), Math.round(5200 * k), 0.06 * k))
    days.push({ day: dayKey(d), usage })
  }
  return days
}

/** ?usagedays=N: N days with usage from a fixed seed. 3 is a big day, a small one and a tiny one, not today. */
function fixedUsage(n: number): UsageDay[] {
  let seed = 7
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646
  const offsets = n === 3 ? [2, 5, 12] : n === 1 ? [0] : Array.from({ length: n }, (_, i) => i + Math.floor(i / 6) + (n > 100 ? Math.floor(i / 90) * 20 : 0))
  const days: UsageDay[] = []
  offsets.forEach((o, i) => {
    const d = new Date(Date.now() - o * 864e5)
    const weekend = d.getDay() === 0 || d.getDay() === 6
    const k = n === 3 ? [1.6, 0.6, 0.004][i] : (0.3 + rnd() * 1.2) * (weekend ? 0.35 : 1) * (1 + o / 600)
    const usage: Usage[] = [mkUsage('ecoslop', 'EcoSlop-9B · Q4_K_M', Math.max(1, Math.round(6 * k)), Math.round(18000 * k), 0)]
    if (n === 3 ? i < 2 : rnd() < 0.75) usage.push(mkUsage('ecohuman', 'Mini 9B · Q4_K_M', Math.max(1, Math.round(9 * k)), Math.round(7000 * k), Math.round(6500 * k)))
    if (n === 3 ? i === 0 : rnd() < 0.35) usage.push(mkUsage('claude', 'claude-sonnet-5-5', Math.max(1, Math.round(4 * k)), Math.round(9000 * k), Math.round(5200 * k), 0.06 * k))
    if (n !== 3 && rnd() < 0.15) usage.push(mkUsage('codex', 'gpt-5.5-codex', Math.max(1, Math.round(3 * k)), Math.round(8000 * k), Math.round(4000 * k)))
    days.push({ day: dayKey(d), usage })
  })
  return days.sort((a, b) => (a.day < b.day ? -1 : 1))
}

function mkUsage(source: UsageSource, model: string, calls: number, input: number, output: number, costUsd: number | null = null): Usage {
  return { source, model, calls, input, output, cached: source === 'claude' ? Math.round(input * 0.6) : 0, costUsd }
}

const fixedDays = q.get('usagedays')
let usageDays: UsageDay[] = fixedDays !== null ? fixedUsage(Number(fixedDays) || 0) : (local.get('usage', null as UsageDay[] | null) ?? seedUsage())

function merge(list: Usage[]): Usage[] {
  const m = new Map<string, Usage>()
  for (const u of list) {
    const k = `${u.source}|${u.model}`
    const p = m.get(k)
    m.set(
      k,
      p
        ? { ...p, calls: p.calls + u.calls, input: p.input + u.input, output: p.output + u.output, cached: p.cached + u.cached, costUsd: p.costUsd === null && u.costUsd === null ? null : (p.costUsd ?? 0) + (u.costUsd ?? 0) }
        : { ...u }
    )
  }
  return [...m.values()]
}

function summary(): UsageSummary {
  const since = (n: number) => dayKey(new Date(Date.now() - (n - 1) * 864e5))
  const within = (n: number) => merge(usageDays.filter((d) => d.day >= since(n)).flatMap((d) => d.usage))
  const today = dayKey(new Date())
  const days = usageDays.filter((d) => d.day <= today && d.usage.length).sort((a, b) => (a.day < b.day ? -1 : 1))
  return { today: within(1), last7: within(7), last30: within(30), all: merge(usageDays.flatMap((d) => d.usage)), days }
}

function record(usage: Usage[]): void {
  const day = dayKey(new Date())
  const entry = usageDays.find((d) => d.day === day)
  if (entry) entry.usage = merge([...entry.usage, ...usage])
  else usageDays.push({ day, usage })
  if (fixedDays === null) local.set('usage', usageDays)
  usageChanged.emit(summary())
}

// ---------- Text: parsing, scoring, rewriting ----------

const SLOP = /\b(delve|tapestry|moreover|furthermore|crucial|landscape|testament|seamless(ly)?|leverage|robust|myriad|paradigm|pivotal|unlock|navigate|elevate|foster|vibrant|in conclusion|it is important to note|fast-paced|unparalleled|spearheaded|results-driven|proven track record|don't hesitate|finds you well|valuable|cutting-edge|innovative|comprehensive|transformative)\b/gi

function hash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return (h >>> 0) / 4294967295
}

const clamp = (x: number) => Math.min(0.99, Math.max(0.01, x))
const logit = (p: number) => Math.log(p / (1 - p))
const words = (s: string) => (s.match(/\S+/g) ?? []).length

function aiLikelihood(text: string): number {
  const hits = (text.match(SLOP) ?? []).length
  const density = hits / Math.max(8, words(text))
  return clamp(0.12 + density * 7 + (hash(text) - 0.5) * 0.25)
}

const GZ5_PASS = 0.469
const PG41_PASS = 0.346

function makeScore(pAi: number, text: string): Score {
  const n = hash(text + '#')
  const gz5 = clamp(1 - pAi + (n - 0.5) * 0.18)
  const pg41 = clamp(1 - pAi + (hash(text + '%') - 0.5) * 0.18)
  const pHuman = Math.min(gz5, pg41)
  const human = clamp(pHuman * 0.92 + 0.04)
  const humanizedAi = (1 - human) * (0.15 + n * 0.3)
  return {
    label: pHuman >= 0.7 ? 'human' : pHuman <= 0.35 ? 'ai' : 'mixed',
    pHuman,
    pAi: 1 - pHuman,
    gz5,
    pg41,
    origin: { human, rawAi: 1 - human - humanizedAi, humanizedAi },
    passesGz5: gz5 >= GZ5_PASS,
    passesPg41: pg41 >= PG41_PASS,
    passesBoth: gz5 >= GZ5_PASS && pg41 >= PG41_PASS,
    gz5PassAt: GZ5_PASS,
    pg41PassAt: PG41_PASS,
    gz5Logit: logit(gz5),
    pg41Logit: logit(pg41),
    tokens: Math.round(words(text) * 1.3),
    truncated: false
  }
}

const SCORED: BlockKind[] = ['paragraph', 'list-item', 'quote']

function parse(text: string, preset: PresetId): Block[] {
  const blocks: Block[] = []
  const paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
  paras.forEach((p, i) => {
    const lines = p.split('\n').map((l) => l.trim())
    for (const line of lines) {
      const md = /^(#{1,3})\s+(.*)$/.exec(line)
      if (md) blocks.push({ kind: (['title', 'heading', 'subheading'] as const)[md[1].length - 1], text: md[2] })
      else if (/^[-*•]\s+/.test(line)) blocks.push({ kind: 'list-item', text: line.replace(/^[-*•]\s+/, '') })
      else if (/^>\s?/.test(line)) blocks.push({ kind: 'quote', text: line.replace(/^>\s?/, '') })
      else if (/^(#\w+\s*)+$/.test(line) || /@|\+\d/.test(line) && words(line) < 12) blocks.push({ kind: 'meta', text: line })
      else if (preset === 'email' && (/^(hi|hello|dear|hey)\b.*,$/i.test(line) || (i >= paras.length - 1 && words(line) < 5))) blocks.push({ kind: 'meta', text: line })
      else if (lines.length === 1 && words(line) <= 8 && !/[.!?]$/.test(line) && preset !== 'tweet')
        blocks.push({ kind: i === 0 && preset !== 'email' ? 'title' : 'heading', text: line })
      else if (lines.length > 1 && preset !== 'tweet') blocks.push({ kind: 'paragraph', text: line })
      else blocks.push({ kind: 'paragraph', text: p })
      if (lines.length === 1 || preset === 'tweet') break
    }
  })
  return blocks
}

/** One segment per block, joined by blank lines; a run of list items is one scoring unit and shares a score. */
function analyse(blocks: Block[], override?: Map<number, Score | null>): Analysis {
  const segments: Segment[] = []
  let text = ''
  let unit: Score | null = null
  blocks.forEach((b, id) => {
    if (text) text += '\n\n'
    if (b.kind === 'list-item' && blocks[id - 1]?.kind !== 'list-item') {
      let end = id
      while (blocks[end + 1]?.kind === 'list-item') end++
      const run = blocks.slice(id, end + 1).map((x) => x.text).join(' ')
      unit = makeScore(aiLikelihood(run), run)
    }
    const fresh = b.kind === 'list-item' ? unit : SCORED.includes(b.kind) && words(b.text) >= 4 ? makeScore(aiLikelihood(b.text), b.text) : null
    const score = override?.has(id) ? override.get(id)! : fresh
    segments.push({ id, kind: b.kind, text: b.text, start: text.length, end: text.length + b.text.length, score })
    text += b.text
  })
  const scored = segments.filter((s) => s.score)
  const weight = scored.reduce((a, s) => a + s.text.length, 0) || 1
  const pAi = scored.reduce((a, s) => a + s.score!.pAi * s.text.length, 0) / weight
  const overall = makeScore(scored.length ? pAi : 0.5, text)
  const w = words(text)
  overall.truncated = w > 2500
  return { text, overall, segments, words: w, tokens: Math.round(w * 1.35) + scored.length * 40, ms: 400 + w * 3 }
}

const REWRITES: [RegExp, string][] = [
  [/In today's fast-paced world, /gi, 'These days '],
  [/It is important to note that /gi, ''],
  [/\b(Moreover|Furthermore|Additionally), /g, 'Also, '],
  [/In conclusion, /gi, 'So '],
  [/\bdelve into\b/gi, 'dig into'],
  [/\bleverag(e|ing)\b/gi, 'us$1'],
  [/\butilize\b/gi, 'use'],
  [/\bcrucial\b/gi, 'important'],
  [/\brobust\b/gi, 'solid'],
  [/\bseamlessly\b/gi, 'smoothly'],
  [/\ba testament to\b/gi, 'a sign of'],
  [/\bvibrant tapestry of\b/gi, 'real'],
  [/\btapestry\b/gi, 'mix'],
  [/\blandscape\b/gi, 'world'],
  [/\bunparalleled\b/gi, 'a lot of'],
  [/\bpivotal\b/gi, 'big'],
  [/\bmyriad of\b/gi, 'lot of'],
  [/\bparadigm\b/gi, 'model'],
  [/\bfoster\b/gi, 'build'],
  [/\bSpearheaded\b/g, 'Led'],
  [/\bResults-driven\b/g, 'Hands-on'],
  [/\bwith a proven track record of\b/gi, 'who keeps'],
  [/\bcutting-edge\b/gi, 'new'],
  [/\binnovative\b/gi, 'useful'],
  [/\bcomprehensive\b/gi, 'full'],
  [/\bI hope this email finds you well\. /gi, ''],
  [/\bPlease don't hesitate to reach out if you have any questions\./gi, 'Any questions, just ask.'],
  [/\byour valuable feedback\b/gi, 'your notes'],
  [/\bit is\b/g, "it's"],
  [/\bdo not\b/g, "don't"],
  [/\bthat is\b/g, "that's"]
]

function rewrite(text: string): string {
  let out = text
  for (const [re, to] of REWRITES) out = out.replace(re, to)
  return out.replace(/(^\s*|[.!?]\s+)([a-z])/g, (_, p: string, c: string) => p + c.toUpperCase())
}

// ---------- Samples ----------

const SAMPLES: Record<string, { kind: ImportedFile['kind']; pages?: number; preset: PresetId; text: string }> = {
  'Remote work.pdf': {
    kind: 'pdf',
    pages: 2,
    preset: 'essay',
    text: `# The Quiet Revolution of Remote Work

In today's fast-paced world, remote work has emerged as a transformative force that is reshaping the landscape of modern employment. It is important to note that this shift is not merely a trend, but a testament to the evolving needs of workers and organizations alike.

## Flexibility and focus

Moreover, remote work offers unparalleled flexibility, allowing employees to seamlessly integrate their professional and personal lives. I started working from home in 2021, and the first thing I noticed was how much quieter my mornings got. My neighbour's dog still barks at nine, though.

## The costs nobody mentions

- Loneliness creeps in after the first few months, and no one tells you about it.
- Furthermore, it is crucial to leverage robust communication tools to foster a vibrant tapestry of collaboration.
- Meetings multiply when the hallway chats disappear.

In conclusion, remote work represents a pivotal moment in the ongoing journey of workplace evolution. By embracing this paradigm, organizations can unlock a myriad of opportunities and navigate the complexities of the digital age.`
  },
  'Jordan Lee CV.docx': {
    kind: 'docx',
    pages: 1,
    preset: 'cv',
    text: `# Jordan Lee

jordan.lee@example.com · +49 151 0134 · Berlin

## Summary

Results-driven product designer with a proven track record of delivering innovative solutions that drive user engagement and foster cross-functional collaboration in fast-paced environments.

## Experience

### Senior Product Designer, a logistics startup, 2021–2025

- Spearheaded a comprehensive redesign of the checkout flow, leveraging data-driven insights to enhance the user experience.
- Cut billing support tickets by 31% after rewriting the invoice screen with the support team.
- Collaborated seamlessly with stakeholders to drive alignment across teams.`
  },
  'Report follow-up.txt': {
    kind: 'txt',
    preset: 'email',
    text: `Hi Sarah,

I hope this email finds you well. I wanted to reach out regarding the quarterly report, which I believe is a crucial step in our ongoing efforts to streamline operations.

I've attached the draft. The March numbers are still off by about two percent, so I'll fix those before Friday.

Please don't hesitate to reach out if you have any questions. I look forward to your valuable feedback.

Best,
Tom`
  },
  'Launch thread.md': {
    kind: 'md',
    preset: 'tweet',
    text: `Hot take: most productivity advice is just people describing their own personality and calling it a system.

In today's fast-paced digital landscape, it is crucial to leverage cutting-edge tools to unlock your full potential and elevate your workflow to new heights. The future belongs to those who embrace innovation and navigate change with a growth mindset every single day.

Shipped the new onboarding today. Took three tries. The third one was the dumbest idea and it worked.

#buildinpublic #startups`
  }
}

let pickIndex = 0

function importSample(name: string): ImportedFile {
  const s = SAMPLES[name]
  const blocks = parse(s.text, s.preset)
  const text = blocks.map((b) => b.text).join('\n\n')
  return { name, path: `/Users/me/Documents/${name}`, kind: s.kind, text, blocks, words: words(text), pages: s.pages }
}

// ---------- Jobs ----------

const jobEvents = emitter<JobEvent>()
const slow = Math.max(1, Number(q.get('slow')) || 1)
const cancelled = new Set<string>()
class Cancelled extends Error {}
type WithoutId<E> = E extends unknown ? Omit<E, 'jobId'> : never
type JobKind = Extract<JobEvent, { type: 'started' }>['kind']

// One job at a time, FIFO, for the window and the simulated MCP client, as in src/main/pipeline/index.ts.
const slotQueue: { jobId: string; kind: JobKind; run(): Promise<void> }[] = []
let slotBusy = false

/** `run` must settle when the job has sent its terminal event. */
function enqueueJob(jobId: string, kind: JobKind, run: () => Promise<void>): void {
  slotQueue.push({ jobId, kind, run })
  void pumpJobs()
}

async function pumpJobs(): Promise<void> {
  if (slotBusy) return
  const job = slotQueue.shift()
  if (!job) return
  slotBusy = true
  try {
    jobEvents.emit({ type: 'started', jobId: job.jobId, kind: job.kind })
    await job.run()
  } finally {
    slotBusy = false
    void pumpJobs()
  }
}

/** A queued job leaves the queue at once with `cancelled`; a running one notices at its next step. */
function cancelJob(jobId: string): void {
  cancelled.add(jobId)
  const i = slotQueue.findIndex((j) => j.jobId === jobId)
  if (i < 0) return
  slotQueue.splice(i, 1)
  jobEvents.emit({ type: 'cancelled', jobId })
}

const mcpChanged = emitter<McpActivity>()
const mcpActivity = createMcpActivity({ onChange: mcpChanged.emit })
const otherFlag = q.get('mcpother')
mcpActivity.setOtherProcess(otherFlag === 'has' || otherFlag === 'wants' ? otherFlag : null)

/** One simulated MCP call: its job events reach the window and the activity log, as in the main process. */
function runMcpCall(kind: string, step: number): void {
  const jobId = crypto.randomUUID()
  const deslop = kind === 'deslop'
  const observer = mcpActivity.begin(deslop ? 'deslop_text' : 'detect_ai_text')
  const emit = (e: WithoutId<JobEvent>) => {
    const event = { ...e, jobId } as JobEvent
    observer.event(event)
    jobEvents.emit(event)
  }
  if (kind === 'cancel')
    setTimeout(() => {
      cancelJob(jobId)
      observer.cancelled()
    }, step / 2)
  enqueueJob(jobId, deslop ? 'deslop' : 'detect', async () => {
    observer.event({ type: 'started', jobId, kind: deslop ? 'deslop' : 'detect' })
    emit({ type: 'stage', stage: 'loading-detector' })
    await loadSlot('detector')
    emit({ type: 'stage', stage: 'scoring' })
    await wait(step)
    if (kind === 'fail') {
      observer.failed()
      return jobEvents.emit({ type: 'error', jobId, message: 'The detector ran out of memory.' })
    }
    const analysis = analyse(parse(SAMPLES[Object.keys(SAMPLES)[0]].text, 'general'))
    if (!deslop) {
      observer.done({ kind: 'detect', label: analysis.overall.label, pHuman: analysis.overall.pHuman })
      return emit({ type: 'done', kind: 'detect', analysis, usage: [] })
    }
    emit({ type: 'stage', stage: 'loading-rewriter', round: 1 })
    await loadSlot('rewriter')
    for (let i = 0; i < 4; i++) {
      emit({ type: 'stage', stage: 'rewriting', round: 1, done: i, total: 4 })
      await wait(step)
    }
    emit({ type: 'stage', stage: 'rescoring', round: 1 })
    await wait(step)
    observer.done({ kind: 'deslop', changed: 4, before: analysis.overall.pHuman, after: 0.93 })
    emit({ type: 'done', kind: 'deslop', result: { before: analysis, after: analysis, rounds: 1, changed: 4 }, usage: [] })
  })
}

/** ?mcp=1: another caller's detect job that holds the models. */
function runMcpJob(seconds: number): void {
  const jobId = crypto.randomUUID()
  const observer = mcpActivity.begin('detect_ai_text')
  const emit = (e: WithoutId<JobEvent>) => {
    const event = { ...e, jobId } as JobEvent
    observer.event(event)
    jobEvents.emit(event)
  }
  enqueueJob(jobId, 'detect', async () => {
    observer.event({ type: 'started', jobId, kind: 'detect' })
    emit({ type: 'stage', stage: 'loading-detector' })
    await loadSlot('detector')
    setEngine({ detector: 'busy' })
    const steps = Math.max(1, Math.round(seconds / 2))
    for (let i = 0; i < steps; i++) {
      emit({ type: 'stage', stage: 'scoring', done: i, total: steps })
      await wait(2000)
    }
    setEngine({ detector: 'ready' })
    const analysis = analyse(parse(SAMPLES[Object.keys(SAMPLES)[0]].text, 'general'))
    observer.done({ kind: 'detect', label: analysis.overall.label, pHuman: analysis.overall.pHuman })
    emit({ type: 'done', kind: 'detect', analysis, usage: [] })
  })
}

async function loadSlot(slot: 'detector' | 'rewriter'): Promise<void> {
  if (engine[slot] === 'ready' || engine[slot] === 'busy') return
  setEngine({ [slot]: 'loading' })
  await wait(900)
  setEngine({ [slot]: 'ready', backend })
}

function runJob(kind: 'detect' | 'deslop', input: JobInput, options?: DeslopOptions): string {
  const jobId = crypto.randomUUID()
  const emit = (e: WithoutId<JobEvent>) => {
    if (cancelled.has(jobId)) throw new Cancelled()
    jobEvents.emit({ ...e, jobId } as JobEvent)
  }
  const tick = async (ms: number) => {
    await wait(ms)
    if (cancelled.has(jobId)) throw new Cancelled()
  }
  const usage = new Map<string, Usage>()
  const spend = (u: Usage) => {
    const k = `${u.source}|${u.model}`
    const p = usage.get(k)
    usage.set(k, p ? merge([p, u])[0] : u)
    emit({ type: 'usage', usage: [...usage.values()] })
  }
  const slop = (a: Analysis) => spend(mkUsage('ecoslop', 'EcoSlop-9B · Q4_K_M', 1 + a.segments.filter((s) => s.score).length, a.tokens, 0))

  const run = async () => {
    emit({ type: 'stage', stage: 'loading-detector' })
    await loadSlot('detector')
    setEngine({ detector: 'busy' })
    emit({ type: 'stage', stage: 'scoring' })
    const blocks = input.blocks ?? parse(input.text, input.preset)
    let analysis = analyse(blocks)
    await tick(500 + analysis.words * 2)
    emit({ type: 'analysis', analysis })
    slop(analysis)
    setEngine({ detector: 'ready' })

    if (kind === 'detect') {
      emit({ type: 'done', kind: 'detect', analysis, usage: [...usage.values()] })
      return
    }
    const o = options!
    if (q.has('joberror')) throw new Error('The rewriter ran out of memory. Pick a smaller quantization.')
    const before = analysis
    const writer = 'ecohuman'
    const rw = byId('rewriter')
    const writerModel = rw.variants.find((v) => v.id === rw.variantId)?.label ?? rw.name
    let round = 0
    const changed = new Set<number>()
    for (round = 1; round <= o.rounds; round++) {
      const pick = (s: Segment) => {
        if (!s.score) return false
        const p = o.target === 'gz5' ? s.score.gz5 : o.target === 'pg41' ? s.score.pg41 : s.score.pHuman
        const line = o.target === 'gz5' ? s.score.gz5PassAt : o.target === 'pg41' ? s.score.pg41PassAt : Math.max(s.score.gz5PassAt, s.score.pg41PassAt)
        return (o.scope === 'all' && round === 1) || p < line
      }
      const targets = analysis.segments.filter(pick)
      if (!targets.length) break
      emit({ type: 'stage', stage: 'loading-rewriter', round })
      await loadSlot('rewriter')
      setEngine({ rewriter: 'busy' })
      const overrides = new Map<number, Score | null>(analysis.segments.map((s) => [s.id, s.score]))
      for (const [i, seg] of targets.entries()) {
        emit({ type: 'stage', stage: 'rewriting', round, done: i, total: targets.length })
        const next = rewrite(seg.text)
        const tokens = next.split(/(?<=\s)/)
        for (let n = 2; n <= tokens.length + 1; n += 2) {
          await tick(28 * slow)
          emit({ type: 'delta', segmentId: seg.id, text: tokens.slice(0, n).join('') })
        }
        // A rewrite that changes nothing is rejected: its preview is dropped at rescoring.
        if (next !== seg.text) {
          const score = makeScore(clamp(seg.score!.pAi * 0.35), next)
          overrides.set(seg.id, score)
          changed.add(seg.id)
          emit({ type: 'segment', segmentId: seg.id, text: next, score })
        }
        spend(mkUsage(writer, writerModel, o.candidates, Math.round(words(seg.text) * 1.4 + 220), Math.round(words(next) * 1.4 * o.candidates), null))
        if (next !== seg.text) blocks[seg.id] = { ...blocks[seg.id], text: next }
      }
      setEngine({ rewriter: settings.keepLoaded ? 'ready' : 'off' })
      emit({ type: 'stage', stage: 'rescoring', round })
      await tick(500)
      analysis = analyse(blocks, overrides)
      emit({ type: 'analysis', analysis })
      slop(analysis)
    }
    emit({
      type: 'done',
      kind: 'deslop',
      result: { before, after: analysis, rounds: Math.min(round, o.rounds), changed: changed.size },
      usage: [...usage.values()]
    })
  }

  // With the slot free, `started` and the first stage are sent synchronously, before the jobId promise resolves, as they can be from main.
  enqueueJob(jobId, kind, () =>
    run()
      .then(() => record([...usage.values()]))
      .catch((err) => {
        setEngine({ detector: engine.detector === 'busy' ? 'ready' : engine.detector, rewriter: engine.rewriter === 'busy' ? 'ready' : engine.rewriter })
        record([...usage.values()])
        jobEvents.emit(err instanceof Cancelled ? { type: 'cancelled', jobId } : { type: 'error', jobId, message: (err as Error).message })
      })
  )
  return jobId
}

/** A draft "written" by the chosen CLI: a canned text, streamed. */
function runGenerate(request: GenerateRequest): string {
  const jobId = crypto.randomUUID()
  const text = [
    'Hi Sam,',
    `Thanks for the note. Here is what you asked for: ${request.prompt.trim().slice(0, 120)}`,
    'It is important to note that this draft leverages a robust, seamless approach, and I hope it finds you well.',
    'Best,\nAlex'
  ].join('\n\n')
  const model = providerModels[request.writer] ?? request.writer
  enqueueJob(jobId, 'generate', async () => {
    jobEvents.emit({ type: 'stage', jobId, stage: 'generating' })
    const parts = text.split(/(?<=\s)/)
    for (let n = 3; n <= parts.length + 2; n += 3) {
      await wait(40)
      if (cancelled.has(jobId)) return jobEvents.emit({ type: 'cancelled', jobId })
      jobEvents.emit({ type: 'draft', jobId, text: parts.slice(0, n).join('') })
    }
    const usage = [mkUsage(request.writer, model, 1, 180, Math.round(words(text) * 1.4), request.writer === 'claude' ? 0.004 : null)]
    record(usage)
    jobEvents.emit({ type: 'done', jobId, kind: 'generate', text, usage })
  })
  return jobId
}

// ---------- Updates ----------

const update: UpdateState = {
  status: q.has('noupdate') ? 'none' : 'available',
  current: '0.1.0',
  latest: q.has('noupdate') ? null : '0.2.0',
  progress: 0,
  canInstall: !q.has('noinstall'),
  url: 'https://github.com/example/deslop/releases/latest'
}
const updateChanged = emitter<UpdateState>()
const setUpdate = (patch: Partial<UpdateState>) => {
  Object.assign(update, patch)
  updateChanged.emit({ ...update })
}

// ---------- Chats ----------

const chats = local.get<Record<string, Chat>>('chats', {})
const saveChats = () => local.set('chats', chats)

// ---------- The API ----------

const api: Api = {
  platform: (q.get('platform') as Api['platform']) ?? 'darwin',
  version: '0.1.0',
  models: {
    get: async () => structuredClone(models),
    async download(ids) {
      for (const id of ids) {
        const c = byId(id)
        if (c.status === 'missing' || c.status === 'paused' || c.status === 'error') {
          c.status = 'queued'
          c.error = undefined
        }
      }
      publishModels()
    },
    async pause(id) {
      const c = byId(id)
      c.status = 'paused'
      c.speed = 0
      publishModels()
    },
    async resume(id) {
      byId(id).status = 'queued'
      publishModels()
    },
    async remove(id) {
      Object.assign(byId(id), { status: 'missing', bytesDone: 0, speed: 0, error: undefined })
      onDisk.get(id)!.clear()
      publishModels()
      if (id === 'rewriter') setEngine({ rewriter: 'off' })
    },
    async setVariant(id, variantId) {
      const c = byId(id)
      const variant = c.variants.find((x) => x.id === variantId)!
      const ready = onDisk.get(id)!.has(variantId)
      Object.assign(c, { variantId, bytesTotal: variant.bytes, bytesDone: ready ? variant.bytes : 0, status: ready ? 'ready' : 'missing' })
      // The rewriter's fit is judged next to the selected detector.
      if (id === 'detector-base') byId('rewriter').variants = assessed('rewriter', detectorGb())
      publishModels()
    },
    async chooseDir() {
      await wait(300)
      models.dir = '/Volumes/External/Deslop'
      models.freeBytes = 1.4e12
      publishModels()
    },
    async revealDir() {},
    async recheck() {
      await wait(400)
      publishModels()
    },
    onChange: modelsChanged.on
  },
  engine: {
    get: async () => ({ ...engine }),
    async unload() {
      setEngine({ detector: 'off', rewriter: 'off', error: undefined })
    },
    onChange: engineChanged.on
  },
  jobs: {
    detect: async (input) => runJob('detect', input),
    deslop: async (input, options) => runJob('deslop', input, options),
    generate: async (request) => runGenerate(request),
    async cancel(jobId) {
      cancelJob(jobId)
    },
    onEvent: jobEvents.on
  },
  files: {
    async pick() {
      await wait(150)
      const names = Object.keys(SAMPLES)
      return [importSample(names[pickIndex++ % names.length])]
    },
    async readDropped(files) {
      await wait(200)
      return Promise.all(
        files.map(async (file): Promise<ImportedFile> => {
          const name = file.name
          if (SAMPLES[name]) return importSample(name)
          const kind = (name.split('.').pop() ?? 'txt') as ImportedFile['kind']
          if (!['txt', 'md', 'pdf', 'docx', 'odt', 'rtf', 'html'].includes(kind))
            return { name, path: name, kind: 'txt', text: '', blocks: [], words: 0, error: 'Unsupported file' }
          if (kind !== 'txt' && kind !== 'md') return { ...importSample('Remote work.pdf'), name, path: name, kind }
          const text = await file.text()
          return { name, path: name, kind, text, blocks: parse(text, 'general'), words: words(text) }
        })
      )
    },
    async export() {
      await wait(250)
      return true
    }
  },
  providers: {
    get: async () => providers(),
    async refresh() {
      await wait(700)
      return providers()
    },
    async setModel(id, model) {
      providerModels[id] = model
      return providers()
    }
  },
  usage: {
    get: async () => summary(),
    async clear() {
      usageDays = []
      if (fixedDays === null) local.set('usage', usageDays)
      usageChanged.emit(summary())
    },
    onChange: usageChanged.on
  },
  mcp: {
    async get() {
      await wait(150)
      return settings.mcp
        ? {
            url: 'http://127.0.0.1:47321/mcp',
            commands: [
              { label: 'Claude Code', command: 'claude mcp add --transport http deslop http://127.0.0.1:47321/mcp' },
              { label: 'Codex', command: 'codex mcp add deslop --url http://127.0.0.1:47321/mcp' }
            ]
          }
        : null
    },
    activity: async () => mcpActivity.get(),
    onActivity: mcpChanged.on
  },

  updates: {
    get: async () => ({ ...update }),
    async check() {
      setUpdate({ status: 'checking' })
      await wait(900)
      setUpdate(update.latest ? { status: 'available' } : { status: 'none' })
      return { ...update }
    },
    async download() {
      setUpdate({ status: 'downloading', progress: 0 })
      while (update.progress < 1) {
        await wait(200)
        setUpdate({ progress: Math.min(1, update.progress + 0.08) })
      }
      setUpdate({ status: 'ready' })
    },
    async install() {
      location.reload()
    },
    onChange: updateChanged.on
  },
  chats: {
    list: async () =>
      Object.values(chats)
        .map(({ id, title, updatedAt, messages }) => {
          const mode = chatMode(messages)
          return mode ? { id, title, updatedAt, mode } : { id, title, updatedAt }
        })
        .sort((a, b) => b.updatedAt - a.updatedAt),
    load: async (id) => (chats[id] ? structuredClone(chats[id]) : null),
    async save(chat) {
      chats[chat.id] = structuredClone(chat)
      saveChats()
    },
    async remove(id) {
      delete chats[id]
      saveChats()
    }
  },
  settings: {
    get: async () => structuredClone(settings),
    async set(patch) {
      settings = { ...settings, ...patch }
      local.set('settings', settings)
      return structuredClone(settings)
    }
  },
  power: {
    lowPower: async () => (win ? 'unknown' : ((q.get('lpm') as 'on' | 'off' | 'unknown' | null) ?? 'off'))
  },
  openExternal: (url) => void window.open(url, '_blank', 'noopener')
}

// Started a moment after load, once the app listens for job events.
if (q.has('mcp')) setTimeout(() => runMcpJob(Number(q.get('mcp')) > 1 ? Number(q.get('mcp')) : 30), 500)

for (const [i, kind] of (q.get('mcpcalls') ?? '').split(',').filter(Boolean).entries())
  setTimeout(() => runMcpCall(kind, Number(q.get('mcpstep')) || 900), 600 + i * 1000)

if (q.has('demo') && !Object.keys(chats).length) {
  const now = Date.now()
  // Stopped results: they render without analysis data, and the sidebar labels each chat by its modes.
  const seed = (title: string, ago: number, modes: ('detect' | 'deslop' | 'write')[]) => {
    const id = crypto.randomUUID()
    const at = now - ago
    const input = { text: title, preset: 'general' as const }
    const results = modes.map((mode) => ({ id: crypto.randomUUID(), role: 'result', at, mode, source: null, input, status: 'cancelled' }))
    chats[id] = { id, title, updatedAt: at, messages: [{ id: crypto.randomUUID(), role: 'user', at, text: title, files: [] }, ...results] }
  }
  seed('Launch thread', 2 * 36e5, ['write', 'deslop'])
  seed('Cover letter draft for the senior product designer role', 5 * 36e5, ['deslop'])
  seed('Remote work.pdf', 3 * 864e5, ['detect'])
  seed('Grant summary', 6 * 864e5, ['detect', 'deslop'])
  // Saved before chats had a mode: no result message, so no label.
  seed('Quarterly update email', 12 * 864e5, [])
  saveChats()
}

window.api = api
