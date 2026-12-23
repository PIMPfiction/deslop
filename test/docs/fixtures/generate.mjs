// Regenerates the PDF fixtures: node test/docs/fixtures/generate.mjs
// Needs Playwright's Chromium (global install is fine) and, for reportlab.pdf, python3 with reportlab.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const essay = JSON.parse(readFileSync(join(here, 'essay.json'), 'utf8'))
const html = (p) => p.replace(/\{[-=]\}/g, '-<br>')
const paras = essay.paragraphs.map((p) => `<p>${html(p)}</p>`).join('\n')
const doc = (css, body) =>
  `<!doctype html><meta charset="utf-8"><style>body{margin:0;font-family:'Liberation Serif',serif}${css}</style>${body}`
const small = 'font-size:9px;width:100%;font-family:sans-serif;padding:0 1in'

const fixtures = [
  {
    file: 'essay.pdf',
    html: doc('body{font-size:20pt;line-height:1.6}p{margin:0 0 1em}', paras),
    pdf: {
      format: 'Letter',
      margin: { top: '1in', bottom: '1in', left: '1in', right: '1in' },
      displayHeaderFooter: true,
      headerTemplate: `<div style="${small};text-align:right">${essay.title} — Draft</div>`,
      footerTemplate: `<div style="${small};text-align:center">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>`
    }
  },
  {
    file: 'indent.pdf',
    html: doc('body{font-size:16pt;line-height:1.35;text-align:justify}p{margin:0;text-indent:2em}', paras),
    pdf: {
      format: 'A4',
      margin: { top: '25mm', bottom: '25mm', left: '25mm', right: '25mm' },
      displayHeaderFooter: true,
      headerTemplate: `<div style="${small}">${essay.title}</div>`,
      footerTemplate: `<div style="${small};text-align:center"><span class="pageNumber"></span></div>`
    }
  },
  {
    file: 'twocol.pdf',
    html: doc(
      'body{font-size:10pt;line-height:1.4}h1{font-size:20pt;margin:0 0 12pt}.cols{columns:2;column-gap:28pt}p{margin:0 0 8pt}',
      `<h1>${essay.title}</h1><div class="cols">${paras}</div>`
    ),
    pdf: { format: 'Letter', margin: { top: '0.8in', bottom: '0.8in', left: '0.8in', right: '0.8in' } }
  },
  {
    file: 'structured.pdf',
    html: doc(
      'body{font-size:11pt;line-height:1.4}h1{font-size:24pt}h2{font-size:16pt}h3{font-size:13pt}p,li{margin:0}ul{margin:0 0 10pt}',
      `<h1>Field Notes</h1><p>${essay.paragraphs[0]}</p><p>${essay.paragraphs[1]}</p><h2>Walking</h2><p>${essay.paragraphs[3]}</p>` +
        `<h3>What I carried</h3><ul><li>A canvas bag with a broken zip.</li><li>${essay.paragraphs[5]}</li><li>Shoes that do not pinch.</li></ul>` +
        `<p><b>A short bold line</b></p><p>${essay.paragraphs[4].replace('{=}', '-')}</p>`
    ),
    pdf: { format: 'A4', margin: { top: '20mm', bottom: '20mm', left: '20mm', right: '20mm' } }
  },
  {
    file: 'scanned.pdf',
    html: doc('div{width:400px;height:500px;margin:40px;background:linear-gradient(#ddd,#888)}', '<div></div>'),
    pdf: { format: 'A4', printBackground: true }
  }
]

const browser = await chromium.launch()
const page = await browser.newPage()
for (const f of fixtures) {
  await page.setContent(f.html)
  await page.pdf({ path: join(here, f.file), ...f.pdf })
}
await browser.close()

execFileSync('python3', ['-I', join(here, 'reportlab_fixture.py'), join(here, 'essay.json'), join(here, 'reportlab.pdf')], {
  stdio: 'inherit'
})
