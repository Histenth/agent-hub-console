#!/usr/bin/env node
/**
 * Bundle the existing TypeScript session providers into one CJS file so the
 * Electron runtime (which ships only src/electron plus dist/desktop) can read
 * real DSH/Codex transcripts without shipping tsx or the server tree.
 */
import { build } from 'esbuild'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(repoRoot, 'dist', 'desktop', 'session-service.cjs')

await build({
  entryPoints: [path.join(repoRoot, 'src', 'server', 'sessions', 'service.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile,
  logLevel: 'error',
  define: {
    'import.meta.url': '__agentHubBundleUrl',
  },
  banner: {
    js: "const __agentHubBundleUrl = require('node:url').pathToFileURL(__filename).href;",
  },
})
console.log('[session-service] built ' + path.relative(repoRoot, outfile))
