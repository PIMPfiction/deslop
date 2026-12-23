---
name: deslop
description: Check whether text reads as AI-written and rewrite the flagged parts so it reads as human, using the local Deslop MCP server (tools detect_ai_text and deslop_text). Use after drafting a blog post, article, email, CV, cover letter, LinkedIn post or tweet that should not be flagged by AI detectors, or when the user asks to "deslop", "humanize", "check for AI" or "score" a text.
---

# Deslop

Deslop runs a local AI-text detector (EcoSlop-9B, calibrated against GPTZero and Pangram) and a rewriter. It is
reached through the `deslop` MCP server. If its tools are missing, the server is not registered: see "MCP" in the
project README (`npm run mcp:setup` prints the registration).

## Tools

- `detect_ai_text { text, preset? }` scores the whole text and each paragraph. Read `label` (`human`, `mixed`, `ai`),
  `p_human` and `passes_both`. Takes a few seconds; the first call also loads the model.
- `deslop_text { text, preset?, target?, rounds?, scope? }` rewrites the flagged paragraphs, re-scores, and repeats.
  Returns the new `text`, `before` and `after` scores, `changed_segments` and token `usage`. Can take minutes on a
  long text.

`preset` tells the parser what the text is, so titles, headings, contact lines and sign-offs are left alone:
`general`, `essay`, `email`, `tweet`, `cv`, `cover-letter`, `linkedin`, `blog`. Always pass the one that fits.

## How to use it

1. Finish the draft first. Send the final text, not an outline. Plain text or Markdown, at most 200,000 characters;
   split anything longer at section breaks.
2. Call `detect_ai_text`. If `passes_both` is true, stop: do not rewrite text that already passes.
3. Otherwise call `deslop_text` once with the same text and preset. Leave `rounds`, `target` and `scope` at their
   defaults unless the user asked for something else.
4. Read the returned text against the original. A rewrite can change a number, a name, a quote, a link or the
   meaning of a sentence. Restore anything factual that drifted, by hand, in the paragraphs concerned.
5. Report the before and after scores and how many paragraphs changed. If `after.passes_both` is still false, say
   so and show which paragraphs remain flagged; do not keep calling `deslop_text` in a loop.

## Rules

- A tool error such as "The EcoHuman rewriter is not downloaded" or "The detector model is not downloaded" is for
  the user to fix in the Deslop app. Tell them; do not retry.
- Scores are probabilities, not proof of who wrote a text. Never present them as evidence about a person.
- Do not use rewrites to hide AI use where disclosure is required, for example in academic work.
- Code blocks, tables and data are not prose: leave them out of what you send, and put them back afterwards.
