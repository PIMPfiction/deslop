// Stand-in for llama-server in the engine tests. Behaviour comes from fake.json next to the launcher script.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log(`-m,    --model FNAME          model path
-ngl,  --gpu-layers, --n-gpu-layers N   max. number of layers to store in VRAM
-fit,  --fit [on|off]                   whether to adjust unset arguments to fit in device memory
-fa,   --flash-attn [on|off|auto]       set Flash Attention use ('on', 'off', or 'auto', default: 'auto')
--lora FNAME                            path to LoRA adapter
--embedding, --embeddings               restrict to only support embedding use case
--pooling {none,mean,cls,last,rank}     pooling type for embeddings
-cram, --cache-ram N                    set the maximum cache size in MiB
--ui,  --webui, --no-ui, --no-webui     whether to enable the web UI
--host HOST                             ip address to listen
--port PORT                             port to listen`)
  process.exit(0)
}

const cfgFile = path.join(path.dirname(process.argv[1]), 'fake.json')
const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null)
const ngl = arg('-ngl')
fs.appendFileSync(cfg.log, JSON.stringify({ pid: process.pid, args }) + '\n')

if (cfg.failWith) {
  console.error(`llama_model_load: error loading model: ${cfg.failWith}`)
  process.exit(1)
}
if (cfg.oomAtNgl && ngl === cfg.oomAtNgl) {
  console.error('ggml_backend_metal_buffer_type_alloc_buffer: error: failed to allocate buffer, size = 5000 MiB')
  console.error('llama_model_load: error loading model: unable to allocate Metal buffer')
  process.exit(1)
}
console.error(`load_tensors: offloaded ${ngl === '0' ? 0 : ngl === null ? 20 : 33}/33 layers to GPU`)

const readyAt = Date.now() + (cfg.loadMs ?? 0)
const width = cfg.width
// Deterministic hidden state for token position t, column i.
const hidden = (t, i) => Math.sin(t * 0.37 + i * 0.11) * 2 + (i % 3) * 0.25

const body = (req) => new Promise((resolve) => {
  let s = ''
  req.on('data', (d) => (s += d))
  req.on('end', () => resolve(s ? JSON.parse(s) : {}))
})

http
  .createServer(async (req, res) => {
    if (req.url === '/health') {
      res.writeHead(Date.now() < readyAt ? 503 : 200).end('{}')
      return
    }
    const b = await body(req)
    if (JSON.parse(fs.readFileSync(cfgFile, 'utf8')).crashOnRequest) process.exit(3)
    if (req.url === '/tokenize') {
      const tokens = b.content.split(/\s+/).filter(Boolean).map((w) => w.length)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ tokens }))
    } else if (req.url === '/embeddings') {
      const rows = b.content.map((_, t) => `[${Array.from({ length: width }, (_, i) => hidden(t, i)).join(',')}]`)
      res.writeHead(200, { 'content-type': 'application/json' })
      // Dribble the reply in small pieces so the streaming parser sees split numbers.
      const text = `[{"index":0,"embedding":[${rows.join(',')}]}]`
      for (let i = 0; i < text.length; i += 37) res.write(text.slice(i, i + 37))
      res.end()
    } else if (req.url === '/v1/chat/completions') {
      fs.appendFileSync(cfg.log, JSON.stringify({ request: b }) + '\n')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const words = (cfg.reply ?? 'A plain rewrite.').split(' ')
      for (const [i, w] of words.entries()) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: (i ? ' ' : '') + w } }] })}\n\n`)
        await new Promise((r) => setTimeout(r, cfg.tokenMs ?? 1))
      }
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 42, completion_tokens: words.length } })}\n\n`)
      res.end('data: [DONE]\n\n')
    } else res.writeHead(404).end()
  })
  .listen(Number(arg('--port')), arg('--host'))
