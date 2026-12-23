# Third-party notices

Deslop's own source code is MIT-licensed (see `LICENSE`). That licence does not cover the models, the runtime or the libraries below, which keep their own licences.

## Models (downloaded at first run, not distributed with the app)

| Model | Publisher | Licence |
| --- | --- | --- |
| DualDet-v3-9B (shown as EcoSlop-9B) | EcoGPT, https://huggingface.co/ecogpt/dualdet-v3-9b | EcoGPT licence, attribution required: "Built with DualDet-v3-9B by EcoGPT" (https://ecogpt.com) |
| EcoHuman: humanizer-mini-9b, -14b, -27b, humanizer-v195b (GGUF) | EcoGPT, https://huggingface.co/ecogpt | Mistral Research License: non-commercial and research use only |
| Qwen3.5-9B-Base (GGUF quantizations by mradermacher) | Qwen team, Alibaba Cloud | Apache-2.0 |

## Runtime (downloaded at first run)

| Component | Licence |
| --- | --- |
| llama.cpp (`llama-server`), https://github.com/ggml-org/llama.cpp | MIT |

## Libraries included in the app

| Library | Licence |
| --- | --- |
| Electron, https://www.electronjs.org | MIT (Chromium and its components: see `LICENSES.chromium.html` in the installed app) |
| React, React DOM, scheduler | MIT |
| PDF.js (`pdfjs-dist`), Mozilla | Apache-2.0 |
| fflate | MIT |
| electron-updater, builder-util-runtime, fs-extra, js-yaml, lazy-val, lodash.escaperegexp, lodash.isequal, tiny-typed-emitter, debug, ms, jsonfile, universalify | MIT |
| semver | ISC |
| sax, graceful-fs | BlueOak-1.0.0 |
| argparse | Python-2.0 |

The full licence texts of these libraries ship with the app in `THIRD_PARTY_LICENSES.txt` (in the app's resources folder),
generated at build time by `scripts/licenses.mjs`.

## Product marks in the Write menu

The Write menu shows each agent CLI's mark next to its name, to identify the product the draft comes from. The marks are
trademarks of their owners. They are not covered by Deslop's MIT licence, and that licence grants no right to use them.
Deslop is not affiliated with, sponsored or endorsed by either owner. No permission has been asked for or obtained:
both owners' published terms allow use of their marks only with their permission (details below), so the marks can be
turned off in one line, `BRAND_MARKS` in `src/renderer/src/components/Icon.tsx`.

| Mark | Owner | Source (fetched 2026-12-22) | Terms |
| --- | --- | --- | --- |
| Claude Spark, shown for Claude Code | Anthropic, PBC | "Claude Spark - Clay.svg" in Anthropic's press kit, https://www.anthropic.com/press-kit (redirects to a zip on assets.claude.com) | Anthropic Trademark Guidelines, https://www.anthropic.com/legal/trademark-guidelines (effective 1 Aug 2024): use only as Anthropic specifically permits, in materials it approves beforehand; no changes to colour, font or proportion; a reasonable space around the mark; no implied sponsorship or affiliation. Contact given for existing business partners: marketing@anthropic.com |
| OpenAI Blossom, shown for Codex | OpenAI | "OAI_OpenAI-Blossom_Black.svg" in "Download OpenAI logos" on https://openai.com/brand/ (white in dark theme, as in the white file of the same set) | OpenAI brand guidelines and Trademark Usage Terms, https://openai.com/brand/: use only for purposes OpenAI expressly authorises; no changes to proportion, colour or shape; reasonable spacing; clear space is built into the logo file and must not be removed or cropped; product logos only under those terms or with separate permission; acknowledge that the logo belongs to OpenAI; no implied endorsement. Requests: partnercomms@openai.com |

How the marks are drawn: the path data and colours are copied unchanged from the files above (Clay `#D97757` for the
Spark, which is the only colourway Anthropic supplies; black or white for the Blossom). Two deviations, because the
icons are 16 px: the Blossom's viewBox is cropped close to the glyph, which OpenAI's guidelines rule out, instead of
keeping the clear space built into its file (at full file size the glyph would be about 8 px), and in the menu each mark
sits on a small plate in the menu's colour, so that the accent-blue highlight of a hovered row never becomes its
background. A row that cannot be chosen dims the mark with opacity. OpenAI's own Codex logo is a lockup of the Blossom
and the "Codex" wordmark, too wide for an icon, so the Blossom is used alone next to the name. OpenAI's guidelines
provide for the Blossom on its own in "contexts that call for a standalone symbol"; that is about its form and is not a
permission for this use.
