import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

const shared = { '@shared': resolve('src/shared') }

/** The built page loads only its own scripts and styles and can reach nothing: no fetch, frames, forms or plugins.
 *  The dev server keeps the looser tag in index.html, which hot reload needs. */
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join('; ')

const strictCsp = (): Plugin => ({
  name: 'deslop:strict-csp',
  apply: 'build',
  transformIndexHtml(html) {
    const tag = /<meta http-equiv="Content-Security-Policy" content="[^"]*"\s*\/?>/
    if (!tag.test(html)) throw new Error('index.html has no Content-Security-Policy meta tag')
    return html.replace(tag, `<meta http-equiv="Content-Security-Policy" content="${CSP}" />`)
  }
})

// Main: `dependencies` stay external and ship in node_modules; devDependencies (pdfjs-dist) are bundled.
// fflate must stay external: its Node ESM build declares a top-level `require`, which collides with the
// `require` shim the bundler adds to the ESM output ("Identifier 'require' has already been declared").
export default defineConfig({
  main: { resolve: { alias: shared } },
  preload: { resolve: { alias: shared }, build: { rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } } } },
  renderer: { resolve: { alias: shared }, plugins: [react(), strictCsp()] }
})
