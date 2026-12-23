<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/logo-light.png">
    <img alt="Deslop" src="docs/logo-light.png" width="300">
  </picture>
</p>

<p align="center">
  <b>Check text for signs of AI writing, and rewrite the parts that get flagged.</b><br>
  A desktop app that runs the EcoSlop-9B detector and the EcoHuman rewriter on your own computer.
  Your own Claude Code or Codex CLI can write the first draft, and other agents can use it over MCP.
</p>

<p align="center">
  <a href="LICENSE"><img alt="Licence: MIT" src="https://img.shields.io/badge/licence-MIT-3b6cf6?style=flat"></a>
  <a href="#install"><img alt="Platforms: macOS, Windows, Linux" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-3b6cf6?style=flat"></a>
  <a href="https://www.electronjs.org"><img alt="Electron 45" src="https://img.shields.io/badge/Electron-45-3b6cf6?style=flat&logo=electron&logoColor=white"></a>
  <a href="https://www.typescriptlang.org"><img alt="TypeScript 7" src="https://img.shields.io/badge/TypeScript-7-3b6cf6?style=flat&logo=typescript&logoColor=white"></a>
  <br>
  <a href="#privacy"><img alt="Detection: on-device" src="https://img.shields.io/badge/detection-on--device-0f8f84?style=flat"></a>
  <a href="#models-and-requirements"><img alt="Detector: EcoSlop-9B" src="https://img.shields.io/badge/detector-EcoSlop--9B-0f8f84?style=flat"></a>
  <a href="#models-and-requirements"><img alt="Rewriter: EcoHuman" src="https://img.shields.io/badge/rewriter-EcoHuman-0f8f84?style=flat"></a>
  <a href="#mcp"><img alt="MCP: stdio and HTTP" src="https://img.shields.io/badge/MCP-stdio%20%C2%B7%20HTTP-0f8f84?style=flat"></a>
  <a href="https://github.com/ggml-org/llama.cpp"><img alt="Runtime: llama.cpp" src="https://img.shields.io/badge/runtime-llama.cpp-0f8f84?style=flat"></a>
  <br>
  <a href="https://github.com/PIMPfiction/deslop/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/PIMPfiction/deslop?style=flat&label=release"></a>
  <a href="https://github.com/PIMPfiction/deslop/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/PIMPfiction/deslop/total?style=flat&label=downloads"></a>
</p>

<p align="center">
  <img alt="An AI-written essay rewritten by Deslop: every changed word marked, and detector scores before and after" src="docs/hero-light.png" width="880">
  <br><sub>An AI-written essay after two rounds: removed words in orange, new ones in blue. Scores are EcoSlop-9B's
  estimates.</sub>
</p>

## What it does

- **Detect.** Scores a text and each of its paragraphs for how likely it is to be flagged as AI-written, calibrated
  against GPTZero 5.0b and Pangram 4.1, and estimates its origin (human, AI, humanized AI). EcoSlop-9B is a detector:
  it estimates whether text is machine-written; it does not judge writing quality.
- **Deslop.** Detects, rewrites the flagged paragraphs with the local EcoHuman model, rescores and repeats (1–5
  rounds, 1–4 candidates per paragraph), then shows the result, a diff and the original.
- **Write.** Your own installed Claude Code or Codex CLI writes a first draft (an email, a post) from a prompt, and
  Deslop then rewrites it locally.
- **Presets that keep structure:** general, essay, email, tweet, CV, cover letter, LinkedIn, blog post. Titles,
  headings, contact lines and sign-offs are kept as they are.
- **Files.** Opens PDF, DOCX, ODT, RTF, HTML, TXT and Markdown (drag and drop or picker); exports TXT, Markdown, DOCX
  and PDF.
- **Rewriter.** A local EcoHuman model: Mini 9B, 14B, 27B or EcoHuman-1.
- **Token usage** per model and per day, for the local models and the CLI that writes drafts.
- **Model list** with published benchmarks and a fit check against your machine's memory.
- **MCP server** so other agents can call detect and deslop, with or without the window open.

## Screens

<table>
  <tr>
    <td align="center" colspan="3">
      <img alt="A new chat: presets above the text field, with Detect, Deslop and Write" src="docs/screen-new-light.png" width="860">
      <br><sub>A new chat: pick a preset, paste a text, then Detect, Deslop or Write</sub>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="33%">
      <img alt="Models view with sizes, memory, fit and benchmark scores" src="docs/screen-models-light.png" width="280">
      <br><sub>Models and how they fit your machine</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <img alt="General settings: appearance, effort, scope and updates" src="docs/screen-general-light.png" width="280">
      <br><sub>Settings</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <img alt="Tweet preset: each post scored separately, with character counts" src="docs/screen-tweet-light.png" width="280">
      <br><sub>Tweet preset, scored per post</sub>
    </td>
  </tr>
</table>

## Install

There are two ways to get Deslop: download a ready-made installer, or get the source code and run or build it
yourself. Either way, the models are downloaded on the first run.

### Option 1: Download a release

Download the installer for your system from the [Releases page](https://github.com/PIMPfiction/deslop/releases):

| System | File |
| --- | --- |
| macOS, Apple Silicon | `Deslop-<version>-mac-arm64.dmg` |
| macOS, Intel | `Deslop-<version>-mac-x64.dmg` |
| Windows x64 / Arm | `Deslop-<version>-win-x64.exe` / `-win-arm64.exe` |
| Linux x64 | `Deslop-<version>-linux-x86_64.AppImage` or `-linux-amd64.deb` |

macOS 13.3 or later, Windows 10 or later, 64-bit Linux.

`SHA256SUMS` in each release lists the checksums of its files.

The macOS builds are signed with a Developer ID and notarized by Apple. The Windows builds are not signed, so
SmartScreen asks for confirmation (More info, Run anyway).

### Option 2: Run it from the source code

You need [Node.js](https://nodejs.org) 22.12 or newer, which comes with npm. Get the code with git:

```sh
git clone https://github.com/PIMPfiction/deslop.git
cd deslop
```

Without git, choose Code → Download ZIP on the repository page, unpack it and open a terminal in that folder.

Then install the dependencies and start the app:

```sh
npm ci
npm run dev
```

To get an installer of your own instead of starting the app from a terminal each time:

```sh
npm run dist        # installer for your system, in dist/
```

A ZIP download has no git remote, which packaging reads for the update feed. In that case add this line to
`package.json` before `npm run dist`, naming your own repository if you publish your own releases:

```json
"repository": "github:PIMPfiction/deslop",
```

[Build from source](#build-from-source) lists the other commands.

The code is MIT-licensed, so with the source you can change whatever you like, build your own version and share it.
The models keep their own licences (see [Licence and attribution](#licence-and-attribution)).

## Set it up with an agent

Paste this into Claude Code, Codex or another coding agent:

```text
Install Deslop for me from https://github.com/PIMPfiction/deslop.
1. Run `git clone https://github.com/PIMPfiction/deslop.git`, then `npm ci` in that folder (Node 22.12 or newer).
2. Start the app with `npm run dev` and wait for me: I download the models in the app window (12 to 23 GB with the rewriter).
3. Run `npm run mcp:setup` and register the stdio server it prints for yourself. Use the printed command as it is;
   do not wrap it in `npm run`.
4. Copy the `skills/deslop` folder into my agent skills folder (Claude Code: `~/.claude/skills/`).
5. Check it: call `detect_ai_text` on a short paragraph and show me the score.
```

## First run

A welcome page and a short introduction show Detect, Deslop and Write, then a check compares your computer with what the
models need: system version, GPU, memory and free disk space. You can skip both. The last step lists what is downloaded:
EcoSlop-9B is required, EcoHuman is optional and selected when it suits your computer. Nothing is downloaded until you
click Download.

<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <img alt="Deslop introduced in setup: flagged words struck out, their replacements beside them" src="docs/screen-setup-intro-light.png" width="280">
      <br><sub>What each feature does</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <img alt="System check: system, GPU, memory, disk and agent CLI, each with a state" src="docs/screen-setup-check-light.png" width="280">
      <br><sub>What your computer can run</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <img alt="Models step: EcoSlop-9B required, one EcoHuman model selected, and the total to download" src="docs/screen-setup-models-light.png" width="280">
      <br><sub>What gets downloaded</sub>
    </td>
  </tr>
</table>

The app downloads what it needs from Hugging Face and GitHub, with pause, resume and checksum verification:

| Component | Source | Size |
| --- | --- | --- |
| llama.cpp server (Metal, CUDA, Vulkan or CPU build, picked for your hardware) | `ggml-org/llama.cpp` releases | 15–600 MB |
| Qwen3.5-9B-Base, Q4_K_M (default) | `mradermacher/Qwen3.5-9B-Base-GGUF` | 5.6 GB |
| EcoSlop-9B adapter (DualDet v3) | `ecogpt/dualdet-v3-9b` | 615 MB |
| EcoHuman rewriter (needed for Deslop and Write): Mini 27B or Mini 9B, Q4_K_M, depending on your machine | `ecogpt/humanizer-mini-27b-GGUF`, `ecogpt/humanizer-mini-9b-GGUF` | 16.7 GB / 5.7 GB |

Models are stored in the app's data folder; Settings → Advanced lets you move them. The adapter is converted to a
llama.cpp LoRA once after download.

## Models and requirements

| Model | Download | Memory | Suggested machine | Licence |
| --- | --- | --- | --- | --- |
| **EcoSlop-9B** detector | 5.6 + 0.6 GB | 7.8 GB | | Apache-2.0 + attribution |
| EcoHuman Mini 9B | 5.7 GB | 7.8 GB | 8 GB GPU / 16 GB Mac | Research only |
| EcoHuman Mini 14B | 9.0 GB | 11.2 GB | 16 GB GPU / 24 GB Mac | Research only |
| EcoHuman Mini 27B | 16.7 GB | 19.2 GB | 24 GB GPU / 32 GB Mac | Research only |
| EcoHuman-1 | 73.2 GB | 77 GB | | Research only |

Sizes are for the default Q4_K_M quantization. Memory is what one model needs, as the app shows it: weights + 10% +
2 GB for context and runtime. On Apple Silicon this is unified memory; with an NVIDIA GPU it is graphics memory,
otherwise system RAM. Suggested machines are the model author's guidance. EcoSlop-9B is Qwen3.5-9B-Base with the DualDet v3 adapter. Other quantizations are listed in
the Models view with Advanced turned on: Q3_K_M to Q8_0, and for EcoHuman-1 IQ2_XXS (32.4 GB, 35.2 GB of memory) and
IQ3_XXS. Licences are under [Licence and attribution](#licence-and-attribution).

The app marks each option Fits, Swaps models or Too large for your machine. It recommends Mini 27B wherever it can
run (a Mac with 32 GB or more, or a 24 GB graphics card) and Mini 9B on smaller machines; Mini 14B and EcoHuman-1 can
be selected but are never the recommendation. When the rewriter does not fit next to the detector, the app swaps the
two in memory, which is slower between the detect and rewrite steps.

### Published benchmarks

All numbers are author-reported (EcoGPT model cards, December 2026); none were measured by this app.

| Detector | Open weights | AI essays caught | At 1% false flags | Humanized AI, 1% false flags | ms / doc |
| --- | --- | --- | --- | --- | --- |
| **EcoSlop-9B** | yes | **97.0%** | **100%** | **61.4%** | **16** |
| GPTZero 5.0b | no | 92.0% | 99.0% | 52.6% | 661 |
| Morph Prism | no | 90.0% | 96.0% | 45.6% | 308 |
| Pangram 4.1 | no | 94.0% | 94.0% | 7.0% | 1,968 |
| Desklib v1 | yes | 77.0% | 52.0% | 14.0% | 84 |
| SuperAnnotate | yes | 87.0% | 29.0% | 7.0% | 27 |

100 AI essays; 57 humanized AI documents.

| EcoHuman | Parameters | Passes both detectors | Fidelity | Both | Length | Numbers kept |
| --- | --- | --- | --- | --- | --- | --- |
| Mini 9B | 9B | 53.1% | 67.2% | 32.8% | 1.00× | 98.6% |
| Mini 14B | 14.8B | 37.5% | 75.0% | 28.1% | 0.95× | 93.6% |
| Mini 27B | 27B | 79.7% | 60.9% | 42.2% | 0.82× | 91.1% |
| EcoHuman-1 | 122.6B | 48.4% | 53.1% | 20.3% | 0.96× | 88.9% |

Single-pass rewrites of 64 held-out AI drafts. "Passes both detectors" is scored by EcoSlop-9B itself, from the same
author. Fidelity is the share passing mechanical checks (length, numbers and dates kept, no loops); "Both" passes
both. Length is the median rewrite length relative to the draft.

## Write with Claude Code or Codex

In Write mode Deslop asks your own installed Claude Code or Codex CLI for a first draft and then rewrites that draft
locally. It starts the unmodified CLI in an empty folder with your user environment, so the CLI uses your own
sign-in; Deslop never reads or stores credentials. Requests and token use count against your own account. The
vendors' terms restrict how subscription sign-ins may be used, including in commercial or hosted products; you are
responsible for complying with them.

## MCP

Deslop is an MCP server with two tools:

| Tool | What it does |
| --- | --- |
| `detect_ai_text` | Scores a text and each paragraph: `human`, `mixed` or `ai`, with the chance of passing GPTZero and Pangram. |
| `deslop_text` | Rewrites the flagged paragraphs, re-scores, repeats, and returns the new text with before/after scores. |

There are two ways to run it:

- Started by the agent, no window (recommended). The agent launches `Deslop --mcp` (installed app) or the command
  `npm run mcp:setup` prints (source). It uses the models the app downloaded and never downloads anything itself.
- From the open app. Turn on the MCP server in Settings; it shows a local URL and the commands to register it.

Good to know:

- Only one process has a model loaded at a time. The app and any number of agent-started servers hand it over to
  each other when idle, so they can all be open together.
- `deslop_text` always uses the local EcoHuman rewriter, which you download in the app (Settings → Models). The
  agent that calls Deslop writes the text; Deslop only checks and rewrites it.
- A rewrite of a long text can take minutes. Codex stops tool calls after 60 seconds by default; the Codex block that
  `mcp:setup` prints raises that limit.
- Other options: `--mcp-http` (serve over HTTP instead of stdio), `--mcp-idle-minutes=<n>` (unload the models after
  n idle minutes, default 5), `--mcp-data-dir=<path>`.
- `skills/deslop` is a skill that tells an agent when and how to use the two tools.

## Build from source

Requires Node.js 22.12 or newer (`.nvmrc`).

```sh
npm ci
npm run dev         # app with hot reload
npm run dev:web     # interface only, in a browser, against sample data
npm run mcp:setup   # prints the MCP registration for Claude Code, Codex and .mcp.json
npm run typecheck
npm test            # unit tests
npm run dist:dir    # unpacked app in dist/ for the current platform
npm run dist        # installers in dist/
```

Packaging reads the GitHub owner and repository (for the update feed) from the `origin` remote; set a `repository`
field in `package.json` if you build from a copy without one.

`DESLOP_MODELS_DIR` fixes the models folder, `DESLOP_LLAMA_SERVER` points at your own `llama-server` binary, and
`DESLOP_DATA_DIR` moves the data folder for the MCP server.

Releases are built by `.github/workflows/release.yml` from a `vX.Y.Z` tag that matches `package.json` and land in a
draft release.

## Updating

With "Check for updates automatically" on (Settings → General), the app looks for a new GitHub release a few seconds
after launch; you choose when to download and restart. Builds that cannot replace themselves (unsigned macOS builds,
Linux `.deb`) open the release page instead.

## Privacy

Text is processed on your computer. The app connects to the network only to download models and the llama.cpp
runtime, to check GitHub for app updates (can be turned off in Settings), and in Write mode, where your request goes
to Claude Code or Codex under your account.

## Responsible use

Detector scores are probabilities, not proof of who wrote a text. Do not use them alone to accuse anyone. Do not use
rewrites to misrepresent authorship where disclosure is required, for example in academic work. Write mode runs
your own Claude Code or Codex sign-in; their terms apply to how it may be used.

## Contact

Questions or feedback: [@castle_scott_ on X](https://x.com/castle_scott_).

## Licence and attribution

Deslop's own code is MIT-licensed; see [LICENSE](LICENSE). That licence does not extend to the models, the runtime or
the bundled libraries, which keep their own licences.

Built with DualDet-v3-9B by EcoGPT ([ecogpt.com](https://ecogpt.com),
[huggingface.co/ecogpt/dualdet-v3-9b](https://huggingface.co/ecogpt/dualdet-v3-9b)). The adapter's licence requires
this attribution.

- DualDet-v3-9B adapter (EcoSlop-9B): EcoGPT licence; attribution required, as above.
- EcoHuman models (humanizer-mini-9b/14b/27b, humanizer-v195b): Mistral AI Research License, research and
  non-commercial use only.
- Qwen3.5-9B-Base: Apache-2.0.
- llama.cpp: MIT.

The models are downloaded by each user from their publishers; they are not part of this repository or its releases.
See [NOTICE.md](NOTICE.md) for the libraries the app ships.
