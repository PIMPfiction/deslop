// The contract between the main process and the renderer. Both sides import from here.

// ---------- Models ----------

export type ComponentId = 'runtime' | 'detector-base' | 'detector-adapter' | 'rewriter'

export interface Variant {
  id: string
  label: string
  /** The model without its quantization ("EcoHuman 27B"), where the label carries one. */
  name?: string
  bytes: number
  /** RAM (or VRAM) in GB below which this variant should not be suggested. */
  minMemGb: number
  recommended?: boolean
  /** Model family this variant belongs to, e.g. "Mini 9B"; matches a row in benchmarks.ts. */
  group?: string
  /** How this variant sits on this machine's memory budget. */
  fit: Fit
}

/** 'fits' = comfortable, 'tight' = will run but leaves little headroom, 'too-large' = will not run acceptably. */
export type Fit = 'fits' | 'tight' | 'too-large'

export interface SystemInfo {
  /** e.g. "macOS 26.1", "Windows 11". */
  os: string
  /** Linux only, e.g. "2.39"; null elsewhere and when it cannot be read. */
  glibc: string | null
  /** e.g. "Apple M3 Pro", "AMD Ryzen 7 7800X3D". */
  chip: string
  cores: number
  memGb: number
  /** e.g. "Apple M3 Pro", "NVIDIA GeForce RTX 4070"; null when none is detected. */
  gpu: string | null
  /** Dedicated VRAM; null for unified memory or when unknown. */
  gpuMemGb: number | null
  /** Memory the models can use: VRAM on machines with a dedicated NVIDIA card, otherwise RAM. */
  budgetGb: number
  /** Inference backend that will be used: "Metal", "CUDA", "Vulkan", "CPU". */
  backend: string
}

export type ComponentStatus =
  | 'missing'
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'verifying'
  /** Post-download work: unpacking the runtime, converting the adapter. */
  | 'preparing'
  | 'ready'
  | 'error'

export interface ComponentState {
  id: ComponentId
  name: string
  /** Where it comes from, e.g. "ecogpt/dualdet-v3-9b". */
  source: string
  url: string
  required: boolean
  /** Short licence tag, e.g. "Attribution", "Apache-2.0", "Research only", "MIT". */
  license: string
  variants: Variant[]
  variantId: string | null
  bytesTotal: number
  bytesDone: number
  /** Bytes per second, 0 when idle. */
  speed: number
  status: ComponentStatus
  error?: string
}

export interface ModelsState {
  dir: string
  /** On the disk that holds `dir`; null when it cannot be read. */
  freeBytes: number | null
  memGb: number
  system: SystemInfo
  components: ComponentState[]
  detectorReady: boolean
  rewriterReady: boolean
}

// ---------- Engine ----------

export type SlotStatus = 'off' | 'loading' | 'ready' | 'busy' | 'error'

export interface EngineState {
  detector: SlotStatus
  rewriter: SlotStatus
  /** "Metal", "CUDA", "Vulkan", "CPU"; null until something has loaded. */
  backend: string | null
  error?: string
}

/** macOS Low Power Mode as pmset reports it; 'unknown' off macOS or when it cannot be read. */
export type LowPowerState = 'on' | 'off' | 'unknown'

// ---------- Detection ----------

export type Verdict = 'human' | 'mixed' | 'ai'

export interface Score {
  label: Verdict
  /** min(gz5, pg41), calibrated. */
  pHuman: number
  pAi: number
  /** Calibrated probability of passing GPTZero 5.0b as human. */
  gz5: number
  /** Calibrated probability of passing Pangram 4.1 as human. */
  pg41: number
  origin: { human: number; rawAi: number; humanizedAi: number }
  passesGz5: boolean
  passesPg41: boolean
  passesBoth: boolean
  /** Where the pass line sits on the gz5 / pg41 probability scale (the model's thresholds, calibrated). */
  gz5PassAt: number
  pg41PassAt: number
  gz5Logit: number
  pg41Logit: number
  tokens: number
  /** Input was longer than the model window and was cut. */
  truncated: boolean
}

/** Structural role of a piece of text. Only 'paragraph', 'list-item' and 'quote' are scored and rewritten;
 *  titles, headings and meta lines (contact details, dates, greetings, sign-offs, hashtags) are kept verbatim. */
export type BlockKind = 'title' | 'heading' | 'subheading' | 'paragraph' | 'list-item' | 'quote' | 'meta'

export interface Block {
  kind: BlockKind
  text: string
}

export interface Segment {
  id: number
  kind: BlockKind
  text: string
  /** Character offsets into Analysis.text. */
  start: number
  end: number
  /** null when the segment is too short to score on its own. */
  score: Score | null
}

export interface Analysis {
  text: string
  overall: Score
  segments: Segment[]
  words: number
  /** Tokens the detector read for this analysis (document pass + segment passes). */
  tokens: number
  ms: number
}

// ---------- Deslop ----------

/** What kind of text this is: drives parsing (title/heading/body awareness) and rewrite constraints. */
export type PresetId = 'general' | 'essay' | 'email' | 'tweet' | 'cv' | 'cover-letter' | 'linkedin' | 'blog'

export interface Preset {
  id: PresetId
  label: string
}

export const PRESETS: Preset[] = [
  { id: 'general', label: 'General' },
  { id: 'essay', label: 'Essay' },
  { id: 'email', label: 'Email' },
  { id: 'tweet', label: 'Tweet' },
  { id: 'cv', label: 'CV' },
  { id: 'cover-letter', label: 'Cover letter' },
  { id: 'linkedin', label: 'LinkedIn' },
  { id: 'blog', label: 'Blog post' }
]

/** A text model the app can call. 'local' is the downloaded EcoHuman model, which does every rewrite; the others are
 *  the user's own installed agent CLIs, which write new text on request. */
export type ProviderId = 'local' | 'claude' | 'codex'
/** An agent CLI that writes the first draft. */
export type WriterId = Exclude<ProviderId, 'local'>

/** A request to write a new text, which the app then deslops. */
export interface GenerateRequest {
  /** What to write, in the user's words. */
  prompt: string
  preset: PresetId
  writer: WriterId
}

export interface ProviderState {
  id: ProviderId
  name: string
  /** Installed (CLI found) or, for 'local', the rewriter model is downloaded. */
  available: boolean
  /** null when it cannot be determined without running a request. */
  loggedIn: boolean | null
  version: string | null
  models: string[]
  model: string | null
  /** `model` as shown to the user when it differs: for 'local', the model without its quantization. */
  modelName?: string
  /** Short reason when unavailable, e.g. "Not installed". */
  note?: string
}

export interface DeslopOptions {
  preset: PresetId
  /** Rewrite only segments the detector flags, or everything. */
  scope: 'flagged' | 'all'
  target: 'both' | 'gz5' | 'pg41'
  /** Maximum detect -> rewrite passes, 1-5. */
  rounds: number
  /** Rewrites generated per segment per pass; the detector keeps the best. 1-4. */
  candidates: number
}

export interface DeslopResult {
  before: Analysis
  after: Analysis
  rounds: number
  /** Number of segments whose text changed. */
  changed: number
}

// ---------- Token usage ----------

export type UsageSource = 'ecoslop' | 'ecohuman' | 'claude' | 'codex'

/** Tokens spent by one model within one job, or aggregated over a period. */
export interface Usage {
  source: UsageSource
  model: string
  calls: number
  input: number
  output: number
  /** Cached input tokens, when the provider reports them. */
  cached: number
  /** Only when the provider reports a cost. */
  costUsd: number | null
}

export interface UsageDay {
  /** Local date, YYYY-MM-DD. */
  day: string
  usage: Usage[]
}

export interface UsageSummary {
  today: Usage[]
  last7: Usage[]
  last30: Usage[]
  all: Usage[]
  /** Every day with usage, oldest first; days without usage are left out. */
  days: UsageDay[]
}

export type JobStage = 'generating' | 'loading-detector' | 'scoring' | 'loading-rewriter' | 'rewriting' | 'rescoring'

export type JobEvent =
  /**
   * The pipeline has taken this job off its queue and is about to run it. Always the job's first event, exactly once; a
   * job cancelled while it waits never gets one. The pipeline runs one job at a time for every caller (the window and the
   * MCP server), so a job without it is still waiting behind someone else's. Any job id that has had `started` and no
   * terminal event yet is the one using the models.
   */
  | { type: 'started'; jobId: string; kind: 'detect' | 'deslop' | 'generate' }
  | { type: 'stage'; jobId: string; stage: JobStage; round?: number; done?: number; total?: number }
  /** Emitted after every scoring pass; in a deslop job the first one is the "before". */
  | { type: 'analysis'; jobId: string; analysis: Analysis }
  /** Live text of a draft being written (full text so far). */
  | { type: 'draft'; jobId: string; text: string }
  /** Live rewrite text for one segment (full text so far, not a diff). */
  | { type: 'delta'; jobId: string; segmentId: number; text: string }
  /** A rewrite was accepted for a segment. */
  | { type: 'segment'; jobId: string; segmentId: number; text: string; score: Score | null }
  /** Running token totals for this job, emitted whenever they change. */
  | { type: 'usage'; jobId: string; usage: Usage[] }
  | { type: 'done'; jobId: string; kind: 'detect'; analysis: Analysis; usage: Usage[] }
  | { type: 'done'; jobId: string; kind: 'deslop'; result: DeslopResult; usage: Usage[] }
  | { type: 'done'; jobId: string; kind: 'generate'; text: string; usage: Usage[] }
  | { type: 'cancelled'; jobId: string }
  | { type: 'error'; jobId: string; message: string }

// ---------- MCP activity ----------

/**
 * One tool call to the app's own MCP server, as the window may see it. It carries nothing of what the client sent or got
 * back: no text, no arguments, no error message, no client name.
 */
export interface McpCall {
  /** Counts up from 1 in this run of the app. */
  id: number
  tool: 'detect_ai_text' | 'deslop_text'
  /** `waiting` until the pipeline takes its job off the queue. */
  state: 'waiting' | 'running' | 'done' | 'failed' | 'cancelled'
  /** The last stage reported, while running. */
  stage?: JobStage
  round?: number
  done?: number
  total?: number
  /** When the call arrived and when it ended, epoch ms. */
  at: number
  endedAt?: number
  /** Only when `done`. */
  outcome?: McpOutcome
}

export type McpOutcome =
  | { kind: 'detect'; label: Verdict; pHuman: number }
  | { kind: 'deslop'; changed: number; before: number; after: number }

export interface McpActivity {
  /** Newest first, capped, in memory only. */
  calls: McpCall[]
  /**
   * What another Deslop process on this data folder (an MCP server an agent started) is doing with the models, read from
   * the engine lock: it `has` them (loaded, perhaps idle) or `wants` them and waits for the app to hand over. Its single
   * calls are not known here.
   */
  otherProcess: 'has' | 'wants' | null
}

// ---------- Files ----------

export type FileKind = 'pdf' | 'docx' | 'odt' | 'rtf' | 'html' | 'txt' | 'md'

export interface ImportedFile {
  name: string
  path: string
  kind: FileKind
  /** Plain text: blocks joined by blank lines. */
  text: string
  /** The same content with structure (titles, headings, list items) recovered from the file. */
  blocks: Block[]
  words: number
  pages?: number
  error?: string
}

export type ExportFormat = 'txt' | 'md' | 'docx' | 'pdf'

// ---------- Chats & settings ----------

export type ChatMode = 'detect' | 'deslop' | 'write'

export interface ChatMeta {
  id: string
  title: string
  updatedAt: number
  /** Derived from the messages by `chatMode` (shared/chat-mode.ts); absent when none is a result. */
  mode?: ChatMode
}

/** Messages are owned by the renderer; the main process stores them as-is. */
export interface Chat extends ChatMeta {
  messages: unknown[]
}

export interface Settings {
  theme: 'system' | 'light' | 'dark'
  gpu: 'auto' | 'off'
  /** Keep both models in memory when there is room, instead of swapping. */
  keepLoaded: boolean
  hfEndpoint: string
  deslop: DeslopOptions
  /** The agent CLI that writes drafts in Write mode. */
  writer: WriterId
  /** Expose detect/deslop to other agents (Claude Code, Codex) through a local MCP server. */
  mcp: boolean
  /** Look for a new release on GitHub at launch. */
  autoUpdate: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  gpu: 'auto',
  keepLoaded: true,
  hfEndpoint: 'https://huggingface.co',
  deslop: { preset: 'general', scope: 'flagged', target: 'both', rounds: 3, candidates: 2 },
  writer: 'claude',
  mcp: false,
  autoUpdate: true
}

export interface JobInput {
  text: string
  preset: PresetId
  blocks?: Block[]
}

export interface McpInfo {
  url: string
  /** Ready-to-paste registration commands, e.g. for Claude Code and Codex. */
  commands: { label: string; command: string }[]
}

// ---------- Updates ----------

export type UpdateStatus = 'idle' | 'checking' | 'none' | 'available' | 'downloading' | 'ready' | 'error'

export interface UpdateState {
  status: UpdateStatus
  current: string
  latest: string | null
  /** 0-1 while downloading. */
  progress: number
  /** False when this build cannot replace itself (e.g. an unsigned macOS build): the UI opens `url` instead of downloading. */
  canInstall: boolean
  /** Release page on GitHub. */
  url: string | null
  error?: string
}

// ---------- The API exposed on window.api ----------

type Unsubscribe = () => void

export interface Api {
  platform: 'darwin' | 'win32' | 'linux'
  version: string
  models: {
    get(): Promise<ModelsState>
    download(ids: ComponentId[]): Promise<void>
    pause(id: ComponentId): Promise<void>
    resume(id: ComponentId): Promise<void>
    /** Stop and delete partial or complete files. */
    remove(id: ComponentId): Promise<void>
    setVariant(id: ComponentId, variantId: string): Promise<void>
    /** Opens a folder picker and moves model storage there. */
    chooseDir(): Promise<void>
    revealDir(): Promise<void>
    /** Reads the free disk space again; the result arrives through onChange. */
    recheck(): Promise<void>
    onChange(cb: (s: ModelsState) => void): Unsubscribe
  }
  engine: {
    get(): Promise<EngineState>
    unload(): Promise<void>
    onChange(cb: (s: EngineState) => void): Unsubscribe
  }
  jobs: {
    /** Both resolve with a jobId; progress and results arrive through onEvent.
     *  Pass `blocks` when the text came from a file so its recovered structure is used;
     *  otherwise the text is parsed according to the preset. */
    detect(input: JobInput): Promise<string>
    deslop(input: JobInput, options: DeslopOptions): Promise<string>
    /** Has an agent CLI write a new text; the finished text arrives in the 'done' event. */
    generate(request: GenerateRequest): Promise<string>
    cancel(jobId: string): Promise<void>
    onEvent(cb: (e: JobEvent) => void): Unsubscribe
  }
  files: {
    /** Shows an open dialog and reads the chosen files. */
    pick(): Promise<ImportedFile[]>
    /** Reads files dropped onto the window. Only real dropped files have a path; others are ignored. */
    readDropped(files: File[]): Promise<ImportedFile[]>
    /** Shows a save dialog. Resolves false if the user cancels. */
    export(req: { format: ExportFormat; name: string; text: string; blocks?: Block[] }): Promise<boolean>
  }
  providers: {
    get(): Promise<ProviderState[]>
    /** Re-detect installed CLIs and login state. */
    refresh(): Promise<ProviderState[]>
    setModel(id: ProviderId, model: string): Promise<ProviderState[]>
  }
  usage: {
    get(): Promise<UsageSummary>
    clear(): Promise<void>
    onChange(cb: (s: UsageSummary) => void): Unsubscribe
  }
  mcp: {
    /** Connection details for the local MCP server, null while disabled. */
    get(): Promise<McpInfo | null>
    /** What MCP clients are doing and did in this run of the app. */
    activity(): Promise<McpActivity>
    onActivity(cb: (a: McpActivity) => void): Unsubscribe
  }
  updates: {
    get(): Promise<UpdateState>
    check(): Promise<UpdateState>
    /** Downloads the update; when it is 'ready', install() restarts into it. */
    download(): Promise<void>
    install(): Promise<void>
    onChange(cb: (s: UpdateState) => void): Unsubscribe
  }
  chats: {
    list(): Promise<ChatMeta[]>
    load(id: string): Promise<Chat | null>
    save(chat: Chat): Promise<void>
    remove(id: string): Promise<void>
  }
  settings: {
    get(): Promise<Settings>
    set(patch: Partial<Settings>): Promise<Settings>
  }
  power: {
    /** Reads macOS Low Power Mode; never changes it. */
    lowPower(): Promise<LowPowerState>
  }
  openExternal(url: string): void
}
