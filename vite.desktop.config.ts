import { defineConfig } from 'vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * Electron's main process loads the built renderer with BrowserWindow.loadFile
 * (a raw file:// URL). Chromium refuses to load ES-module scripts and CORS
 * crossorigin assets from file://, which yields a blank window. Ship a
 * classic, deferred IIFE bundle instead so the production build works with
 * loadFile, while the dev server keeps using native ES modules on port 5175.
 */
function fileProtocolFriendlyHtml(): Plugin {
  return {
    name: 'agenthub-desktop-file-protocol-friendly-html',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        return html
          .replace(/<link[^>]*rel="modulepreload"[^>]*>\s*/g, '')
          .replace(/\s+crossorigin(?:="[^"]*")?/g, '')
          .replace(/<script type="module"/g, '<script defer')
      },
    },
  }
}

// Standalone Vite root for the Electron desktop task workspace renderer.
// Build with: vite build --config vite.desktop.config.ts
export default defineConfig({
  root: 'src/desktop',
  base: './',
  plugins: [react(), fileProtocolFriendlyHtml()],
  build: {
    outDir: '../../dist/desktop',
    emptyOutDir: true,
    modulePreload: false,
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        // File-protocol-safe single bundle; the app has no dynamic imports.
        format: 'iife',
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5175,
    strictPort: true,
  },
})
