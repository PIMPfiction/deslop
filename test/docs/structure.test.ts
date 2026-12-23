import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseBlocks } from '../../src/main/docs/structure.ts'
import type { Block, PresetId } from '../../src/shared/types.ts'

const kinds = (text: string, preset: PresetId) => parseBlocks(text, preset).map((b) => [b.kind, b.text.split('\n')[0]])

test('email: subject, headers, greeting, sign-off with signature, quoted reply', () => {
  const email = `Subject: Q3 planning offsite
To: Anna Berg <anna@acme.com>
Cc: ops@acme.com

Hi Anna,

Thanks for pulling together the agenda so quickly. I think the morning block is a little overloaded; we could move the budget review to the afternoon.

Could you also check whether the venue can do a vegetarian lunch for twelve? Last time we ran short.

Best,
Marco
Head of Operations, Acme
+90 555 123 45 67

On Tue, 3 Sep 2026 at 10:02, Anna Berg <anna@acme.com> wrote:
> Here is a first draft of the agenda.`
  const blocks = parseBlocks(email, 'email')
  assert.deepEqual(blocks.map((b) => b.kind), ['title', 'meta', 'meta', 'paragraph', 'paragraph', 'meta', 'meta'])
  assert.equal(blocks[1].text, 'To: Anna Berg <anna@acme.com>\nCc: ops@acme.com')
  assert.equal(blocks[5].text, 'Best,\nMarco\nHead of Operations, Acme\n+90 555 123 45 67')
  assert.match(blocks[6].text, /^On Tue.*wrote:\n> Here is/)
})

test('email: Turkish greeting and sign-off, no headers', () => {
  const email = `Merhaba Elif Hanım,

Toplantı notlarını ekte gönderiyorum. Bir sonraki adımları perşembe günü konuşabiliriz.

Saygılarımla,
Kerem Yılmaz`
  assert.deepEqual(kinds(email, 'email'), [
    ['meta', 'Merhaba Elif Hanım,'],
    ['paragraph', 'Toplantı notlarını ekte gönderiyorum. Bir sonraki adımları perşembe günü konuşabiliriz.'],
    ['meta', 'Saygılarımla,']
  ])
})

test('email: greeting on the same block as the body is split off', () => {
  assert.deepEqual(kinds('Hi Sam,\nThe build is green again. I merged the fix this morning.\n\nThanks,\nJo', 'email'), [
    ['meta', 'Hi Sam,'],
    ['paragraph', 'The build is green again. I merged the fix this morning.'],
    ['meta', 'Thanks,']
  ])
})

test('tweet: numbered thread without blank lines, hashtag line as meta, never merged', () => {
  const thread = `1/ Most productivity advice is written by people who have never had a toddler.
2/ Stop planning your day in hours. Plan it in fifteen-minute blocks.
3/ Keep a "resume list": one line per task.
#productivity #parenting`
  assert.deepEqual(kinds(thread, 'tweet'), [
    ['paragraph', '1/ Most productivity advice is written by people who have never had a toddler.'],
    ['paragraph', '2/ Stop planning your day in hours. Plan it in fifteen-minute blocks.'],
    ['paragraph', '3/ Keep a "resume list": one line per task.'],
    ['meta', '#productivity #parenting']
  ])
  assert.deepEqual(
    kinds('(1) First tweet\nstill first\n(2) Second\n\nThird, after a blank line\n@someone https://x.com/a', 'tweet').map((k) => k[0]),
    ['paragraph', 'paragraph', 'paragraph', 'meta']
  )
  // A short heading-like tweet stays a tweet.
  assert.deepEqual(kinds('Big news today\n\nWe shipped it', 'tweet').map((k) => k[0]), ['paragraph', 'paragraph'])
})

test('cv: name, headline, contact, sections (EN/TR/caps), roles, bullets, skill lists', () => {
  const cv = `Ayşe Demir
Senior Backend Engineer
Istanbul, Türkiye | ayse.demir@example.com | +90 532 000 11 22 | github.com/aysedemir

SUMMARY
Backend engineer with eight years of experience building payment systems that stay up when traffic spikes.

Experience
Senior Engineer — Acme Payments · 2021–Present
- Led the migration of the ledger service to three services, cutting p99 latency by 40%.
- Mentored four engineers through their first on-call rotations.

Backend Engineer, Kargo Labs, 2017 – 2021
• Built the shipment tracking API used by 200 merchants.

Eğitim
BSc Computer Engineering, Boğaziçi University, 2013–2017

Yetenekler:
Go, PostgreSQL, Kafka, Kubernetes, Terraform
Languages: Turkish, English, German`
  assert.deepEqual(kinds(cv, 'cv'), [
    ['title', 'Ayşe Demir'],
    ['subheading', 'Senior Backend Engineer'],
    ['meta', 'Istanbul, Türkiye | ayse.demir@example.com | +90 532 000 11 22 | github.com/aysedemir'],
    ['heading', 'SUMMARY'],
    ['paragraph', 'Backend engineer with eight years of experience building payment systems that stay up when traffic spikes.'],
    ['heading', 'Experience'],
    ['subheading', 'Senior Engineer — Acme Payments · 2021–Present'],
    ['list-item', 'Led the migration of the ledger service to three services, cutting p99 latency by 40%.'],
    ['list-item', 'Mentored four engineers through their first on-call rotations.'],
    ['subheading', 'Backend Engineer, Kargo Labs, 2017 – 2021'],
    ['list-item', 'Built the shipment tracking API used by 200 merchants.'],
    ['heading', 'Eğitim'],
    ['subheading', 'BSc Computer Engineering, Boğaziçi University, 2013–2017'],
    ['heading', 'Yetenekler:'],
    ['meta', 'Go, PostgreSQL, Kafka, Kubernetes, Terraform']
  ])
  // Skill lists stay verbatim, grouped with the next meta line.
  assert.equal(parseBlocks(cv, 'cv').at(-1)!.text, 'Go, PostgreSQL, Kafka, Kubernetes, Terraform\nLanguages: Turkish, English, German')
})

test('cv: bullets with year ranges stay list items; employer lines are subheadings', () => {
  const cv = `Jane Doe
Engineer

EXPERIENCE
Acme Corp, Staff Engineer
2019 - Present
- Grew platform revenue from 1.2M to 3.4M between 2019 - 2022 while leading three teams
- Reduced cloud spend 35% (2020 - 2021) by moving batch jobs to spot instances
- Call me on +44 20 7946 0958 for references`
  assert.deepEqual(kinds(cv, 'cv').map((k) => k[0]), [
    'title',
    'subheading',
    'heading',
    'subheading',
    'subheading',
    'list-item',
    'list-item',
    'list-item'
  ])
  assert.deepEqual(kinds('Jane Doe\n\n+44 20 7946 0958 · jane@doe.dev', 'cv').map((k) => k[0]), ['title', 'meta'])
  assert.deepEqual(kinds('Jane Doe\n\nWorked there 2019 - 2022 on things', 'cv').map((k) => k[0]), ['title', 'subheading'])
})

test('cover-letter: address/date header and greeting, sign-off and name', () => {
  const letter = `Marco Rossi
Via Roma 12, 20121 Milano
14 March 2026

Dear Hiring Manager,

I am writing to apply for the Product Designer role at Northwind Studio. Over the past five years I have designed booking flows.

Thank you for your time and consideration.

Kind regards,
Marco Rossi`
  assert.deepEqual(kinds(letter, 'cover-letter'), [
    ['meta', 'Marco Rossi'],
    ['meta', 'Dear Hiring Manager,'],
    ['paragraph', 'I am writing to apply for the Product Designer role at Northwind Studio. Over the past five years I have designed booking flows.'],
    ['paragraph', 'Thank you for your time and consideration.'],
    ['meta', 'Kind regards,']
  ])
})

test('linkedin: short first line becomes the title, punchy lines are not headings, hashtags are meta', () => {
  const post = `Nobody tells you this about your first job

I spent my first year trying to look busy. It took me far too long to notice who was trusted.

Ask the question

It costs less than you think.

#careers #firstjob`
  assert.deepEqual(kinds(post, 'linkedin').map((k) => k[0]), ['title', 'paragraph', 'paragraph', 'paragraph', 'meta'])
  // Without a blank line after it the first line is part of the body.
  assert.deepEqual(kinds('Short hook\nand the rest of the post follows right away.', 'linkedin').map((k) => k[0]), ['paragraph'])
})

test('generic presets: markdown markers, detected title and headings, lists, quotes, code', () => {
  const text = `Why We Walk

The first thing you notice when you stop hurrying is how loud the city becomes.

A SHORT HISTORY
People have walked for a long time, mostly because they had to.

What changed:
- cars
- suburbs
  that sprawled
1. one

> A quoted line
> continues

## Notes
### Sources
\`\`\`
code block

still code
\`\`\`
The end.`
  const blocks = parseBlocks(text, 'essay')
  assert.deepEqual(blocks, [
    { kind: 'title', text: 'Why We Walk' },
    { kind: 'paragraph', text: 'The first thing you notice when you stop hurrying is how loud the city becomes.' },
    { kind: 'heading', text: 'A SHORT HISTORY' },
    { kind: 'paragraph', text: 'People have walked for a long time, mostly because they had to.' },
    { kind: 'heading', text: 'What changed:' },
    { kind: 'list-item', text: 'cars' },
    { kind: 'list-item', text: 'suburbs\nthat sprawled' },
    { kind: 'list-item', text: '1. one' },
    { kind: 'quote', text: 'A quoted line\ncontinues' },
    { kind: 'heading', text: 'Notes' },
    { kind: 'subheading', text: 'Sources' },
    { kind: 'meta', text: '```\ncode block\n\nstill code\n```' },
    { kind: 'paragraph', text: 'The end.' }
  ] satisfies Block[])
  assert.equal(parseBlocks('# Title\n\nBody text here.', 'blog')[0].kind, 'title')
  assert.equal(parseBlocks('## Section\n\nBody text here.', 'general')[0].kind, 'heading')
})

test('generic: sentences, greetings and a final short line are not headings', () => {
  assert.deepEqual(kinds('This is a sentence.\n\nAnother one here.', 'general').map((k) => k[0]), ['paragraph', 'paragraph'])
  assert.deepEqual(kinds('Hello there,\nhow are you doing today', 'general').map((k) => k[0]), ['paragraph'])
  assert.deepEqual(kinds('Some longer body text goes first in this note.\n\nSee you soon', 'general').map((k) => k[0]), [
    'paragraph',
    'paragraph'
  ])
  // Non-Latin and accented text goes through untouched.
  assert.deepEqual(kinds('Çalışma Notları\n\nBugün şehirde uzun bir yürüyüş yaptım ve çok şey öğrendim.', 'general').map((k) => k[0]), [
    'title',
    'paragraph'
  ])
})

test('empty input and CRLF', () => {
  assert.deepEqual(parseBlocks('', 'general'), [])
  assert.equal(parseBlocks('one\r\ntwo', 'general')[0].text, 'one\ntwo')
})

// Blog titles matter for SEO, so the opening line of a post is found as its title (and never rewritten) in its usual
// shapes, while an opening sentence stays body text.
const BODY = 'My starter was bubbly and smelled right, yet every loaf came out of the oven flat and dense. After three weekends of failed bakes I started writing down every variable I could control.'
const MORE = 'Most of the time the culprit is overproofing, and the fix is simpler than you think once you know what to look for.'
const LONG_TITLE = 'How I finally fixed my flat sourdough loaves after three months of trial and error at home'
const GENERIC_PRESETS: PresetId[] = ['blog', 'essay', 'general']

test('generic presets: the opening line is the title when it asks, exclaims, counts, has a colon or runs long', () => {
  const titles = [
    'Why does my sourdough collapse?',
    'Stop overproofing your bread!',
    'Sourdough 101: A Beginner’s Guide',
    '10 ways to keep your starter alive',
    '10 Ways to Keep Your Starter Alive',
    LONG_TITLE,
    'How I Finally Fixed My Flat Sourdough Loaves After Three Months of Trial and Error at Home in My Tiny Kitchen',
    'Ekşi mayalı ekmeğim neden çöküyor?',
    'Ekşi Maya Rehberi: Yeni Başlayanlar İçin 7 İpucu',
    'Ekşi mayayı canlı tutmanın 10 yolu'
  ]
  for (const preset of GENERIC_PRESETS)
    for (const title of titles) {
      // With a blank line after the title, and with the body starting on the very next line.
      for (const text of [`${title}\n\n${BODY}\n\n${MORE}`, `${title}\n${BODY}\n\n${MORE}`])
        assert.deepEqual(parseBlocks(text, preset), [
          { kind: 'title', text: title },
          { kind: 'paragraph', text: BODY },
          { kind: 'paragraph', text: MORE }
        ], `${preset}: ${JSON.stringify(text.slice(0, 50))}`)
    }
})

test('generic presets: opening sentences, greetings, dialogue and lone lines are not titles', () => {
  for (const preset of GENERIC_PRESETS) {
    const first = (text: string) => parseBlocks(text, preset)[0]
    // A post that starts with its first paragraph has no title.
    assert.equal(first(`${BODY}\n\n${MORE}`).kind, 'paragraph')
    // A one-line hook ending in a period is body text, with or without a blank line after it.
    assert.equal(first(`I quit my job last week.\n\n${BODY}`).kind, 'paragraph')
    assert.deepEqual(parseBlocks(`I quit my job last week.\n${BODY}`, preset).map((b) => b.kind), ['paragraph'])
    // So is a title-cased line ending in a period, a greeting, a line of dialogue and an over-long line.
    assert.equal(first(`The Sourdough Guide.\n\n${BODY}`).kind, 'paragraph')
    assert.equal(first(`Hello everyone!\n\n${BODY}`).kind, 'paragraph')
    // Interjections and sign-offs: a question needs two words, an exclamation three.
    for (const line of ['Wow!', 'Good news!', 'Thank you!', 'Why?'])
      assert.equal(first(`${line}\n\n${BODY}`).kind, 'paragraph', line)
    // A long lead-in ending in a colon introduces what follows.
    const leadIn = 'Here are the five things I wish someone had told me before I started baking bread at home:'
    assert.equal(first(`${leadIn}\n\n${BODY}`).kind, 'paragraph')
    assert.equal(first(`— Is it ready yet?\n\n${BODY}`).kind, 'paragraph')
    assert.equal(first(`${LONG_TITLE} and then some more words to push it well past the limit\n\n${BODY} ${BODY}`).kind, 'paragraph')
    // A short reply needs a longer body after it to be a title.
    assert.deepEqual(parseBlocks('Really?\n\nYes.', preset).map((b) => b.kind), ['paragraph', 'paragraph'])
    // A long first line that wraps into a paragraph of similar lines stays one paragraph.
    assert.equal(first(`${LONG_TITLE}\nand a second line of about the same length that carries on with the sentence`).kind, 'paragraph')
  }
})

test('linkedin keeps its own title rule: a short first line, never a long one', () => {
  assert.equal(parseBlocks(`Why does my sourdough collapse?\n\n${BODY}`, 'linkedin')[0].kind, 'title')
  assert.equal(parseBlocks(`I quit my job last week.\n\n${BODY}`, 'linkedin')[0].kind, 'title')
  assert.equal(parseBlocks(`${LONG_TITLE}\n\n${BODY}`, 'linkedin')[0].kind, 'paragraph')
})

test('generic presets: question headings in the body come in sets; a lone question line is body text', () => {
  const kindsOf = (text: string) => parseBlocks(text, 'blog').map((b) => b.kind)
  // Two standalone questions: both are section headings (sentence case, Title Case and Turkish alike).
  assert.deepEqual(kindsOf(`Sourdough basics\n\n${BODY}\n\nWhy Does It Collapse?\n\n${MORE}\n\nNeden çöküyor?\n\n${BODY}`), [
    'title', 'paragraph', 'heading', 'paragraph', 'heading', 'paragraph'
  ])
  // One question next to an ordinary heading, and headings with a colon or a number.
  assert.deepEqual(kindsOf(`Sourdough basics\n\n${BODY}\n\nStep 1: Feed your starter\n\n${MORE}\n\nHow long should it rise?\n\n${BODY}`), [
    'title', 'paragraph', 'heading', 'paragraph', 'heading', 'paragraph'
  ])
  assert.deepEqual(kindsOf(`Sourdough basics\n\n${BODY}\n\n3 signs of overproofing\n${MORE}`), ['title', 'paragraph', 'heading', 'paragraph'])
  // A single rhetorical question in a post without sections stays body text, as do exclamations and dialogue.
  assert.deepEqual(kindsOf(`Sourdough basics\n\n${BODY}\n\nSo what went wrong?\n\n${MORE}`), ['title', 'paragraph', 'paragraph', 'paragraph'])
  assert.deepEqual(kindsOf(`Sourdough basics\n\n${BODY}\n\nShape it tight!\n\n${MORE}\n\nStep 2: Bake\n\n${BODY}`), [
    'title', 'paragraph', 'paragraph', 'paragraph', 'heading', 'paragraph'
  ])
  assert.deepEqual(kindsOf(`Sourdough basics\n\n${BODY}\n\n— Is it ready?\n\n${MORE}\n\nStep 2: Bake\n\n${BODY}`), [
    'title', 'paragraph', 'paragraph', 'paragraph', 'heading', 'paragraph'
  ])
  // Questions stay body text outside the generic presets.
  assert.deepEqual(parseBlocks(`${BODY}\n\nCould we meet Thursday?\n\n${MORE}\n\nOr Friday?\n\n${BODY}`, 'email').map((b) => b.kind), [
    'paragraph', 'paragraph', 'paragraph', 'paragraph', 'paragraph'
  ])
})

test('write mode: a drafted blog post, plain text without Markdown, keeps its question title and headings', () => {
  const draft = `Why does my sourdough collapse?\n\n${BODY}\n\nIs your starter ready?\n\n${MORE}\n\nAre you overproofing?\n\n${BODY}`
  const blocks = parseBlocks(draft, 'blog')
  assert.deepEqual(blocks.map((b) => b.kind), ['title', 'paragraph', 'heading', 'paragraph', 'heading', 'paragraph'])
  assert.equal(blocks[0].text, 'Why does my sourdough collapse?')
})

test('generic presets: the title rule never takes the only body text of a document', () => {
  const code = '```python\nxs = [1, 2, 3]\nprint(list(reversed(xs)))\nprint(xs[::-1])\n```'
  const link = `https://example.com/${'everything-we-learned-about-baking-'.repeat(5)}`
  for (const preset of GENERIC_PRESETS)
    for (const [line, rest] of [
      ['How do I reverse a list in Python?', code],
      ['We wrote down everything we learned about baking sourdough at home with small kids', link]
    ])
      // Code, tables, links and hashtags are not scored: with the line as a title, nothing would be left to analyse.
      assert.deepEqual(parseBlocks(`${line}\n\n${rest}`, preset).map((b) => b.kind), ['paragraph', 'meta'], line)
})

test('generic presets: questions in a row are body text, not headings', () => {
  const kindsOf = (text: string) => parseBlocks(text, 'general').map((b) => b.kind)
  // Rhetorical questions one after another have no section under them.
  assert.deepEqual(kindsOf(`Sourdough basics\n\n${BODY}\n\nSo what do you do?\n\nDo you give up?\n\nDo you start over?\n\n${MORE}`), [
    'title', 'paragraph', 'paragraph', 'paragraph', 'paragraph', 'paragraph'
  ])
  // A pasted list of questions keeps its questions as the text to check.
  assert.deepEqual(kindsOf('What is your name?\n\nWhere do you live right now?\n\nWhat do you do for work?\n\nWhy did you apply?').slice(1), [
    'paragraph', 'paragraph', 'paragraph'
  ])
  // A title that asks, right above a first section that asks, keeps both.
  assert.deepEqual(kindsOf(`Why does my loaf collapse?\n\nIs it the flour?\n\n${BODY}\n\nIs it the oven?\n\n${MORE}`), [
    'title', 'heading', 'paragraph', 'heading', 'paragraph'
  ])
})

test('generic presets: an email sign-off does not turn a question in the email into a heading', () => {
  for (const sign of ['Best regards\n\nAnna', 'Thanks\n\nAnna\n\nSent from my phone', 'Saygılarımla\n\nAyşe']) {
    const email = parseBlocks(`Hi Sam,\n\n${BODY}\n\nCould we meet on Thursday?\n\n${MORE}\n\n${sign}`, 'general')
    assert.equal(email.find((b) => b.text.startsWith('Could we'))?.kind, 'paragraph', sign)
  }
})

test('generic presets: an opening sentence is not a title when its full stop is inside a quote or bracket, or not Latin', () => {
  const chinese = '我开始做酸面包已经三年了，但是每次烤出来的面包都是又扁又硬，直到上个月我才明白问题出在哪里，原来是发酵的时间太长了，而不是面粉的质量不好，所以我决定把经验写下来分享给大家。'
  for (const line of [
    'After three months of failed bakes I finally understood what my grandmother meant by “patience.”',
    'My boss looked at me over the table last Tuesday morning and said "we are done here."',
    'We moved the whole bakery across town over a single weekend last March (and lived to tell the tale!)',
    chinese
  ])
    for (const preset of GENERIC_PRESETS)
      assert.equal(parseBlocks(`${line}\n\n${BODY}\n\n${MORE}\n\n${MORE}`, preset)[0].kind, 'paragraph', line)
  // A long title that merely ends in a quoted phrase or a bracket is still one.
  for (const line of ['Everything my grandmother taught me about bread, flour, water and what she always called “patience”', `${LONG_TITLE} (with photos)`])
    assert.equal(parseBlocks(`${line}\n\n${BODY}\n\n${MORE}`, 'blog')[0].kind, 'title', line)
})

test('generic presets: a question that is the only body text stays body text, whatever headings surround it', () => {
  const text = 'Release notes\n\nVersion two\n\nWhat changed in this release?\n\nDownloads\n\n| File | Size |\n| --- | --- |\n| a.zip | 10 MB |'
  for (const preset of GENERIC_PRESETS)
    assert.deepEqual(parseBlocks(text, preset).map((b) => b.kind), ['title', 'heading', 'paragraph', 'heading', 'meta'])
})
