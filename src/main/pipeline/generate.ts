// Writing a new text with the user's agent CLI (Claude Code, Codex). This is the only job the CLIs do: the draft that
// comes back is then scored and rewritten locally like any pasted text.
import type { GenerateRequest } from '@shared/types'
import type { Ctx } from './index.ts'

const DRAFT_INTERVAL_MS = 66

const KIND: Record<GenerateRequest['preset'], string> = {
  general: 'a text',
  essay: 'an essay',
  email: 'an email',
  tweet: 'a tweet',
  cv: 'a CV',
  'cover-letter': 'a cover letter',
  linkedin: 'a LinkedIn post',
  blog: 'a blog post'
}

/** What the writer is told besides the user's request. */
export function writerSystem(preset: GenerateRequest['preset']): string {
  const kind = KIND[preset]
  return [
    `You are writing ${kind} for the user. Write exactly what they ask for, in the language they ask in.`,
    'Reply with the finished text only: no introduction, no notes, no options to choose from, no questions back.',
    'Plain text with blank lines between paragraphs. No Markdown code fences, no bold or italic markers.',
    // Deslop finds the title and headings by their lines and never rewrites them; a lone line is the clearest signal.
    'Put a title or section heading, if the text has one, alone on its line with a blank line after it.',
    'Do not invent facts, names, numbers or dates the user did not give; leave a short [placeholder] instead.'
  ].join('\n')
}

/** Drops a wrapping code fence and surrounding space, which chat models add despite being told not to. */
export function cleanDraft(text: string): string {
  const t = text.trim()
  const fenced = /^```[\w-]*\n([\s\S]*?)\n```$/.exec(t)
  return (fenced ? fenced[1] : t).trim()
}

export async function generate(ctx: Ctx, request: GenerateRequest): Promise<string> {
  ctx.send({ type: 'stage', stage: 'generating' })
  if (!ctx.deps.writer) throw new Error('No writer is available.')
  const writer = await ctx.deps.writer(request.writer)
  ctx.signal.throwIfAborted()
  let last = 0
  const { text, usage } = await writer.rewrite({
    system: writerSystem(request.preset),
    prompt: request.prompt,
    signal: ctx.signal,
    onText: (soFar) => {
      if (Date.now() - last < DRAFT_INTERVAL_MS) return
      last = Date.now()
      ctx.send({ type: 'draft', text: soFar })
    }
  })
  ctx.signal.throwIfAborted()
  ctx.usage(usage)
  const draft = cleanDraft(text)
  if (!draft) throw new Error(`${writer.id === 'codex' ? 'Codex' : 'Claude Code'} returned no text.`)
  return draft
}
