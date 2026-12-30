// Standalone static preview. The Electron entry point and production renderer are untouched.
import { build } from 'vite'
import { fileURLToPath } from 'node:url'
import { writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
const root=fileURLToPath(new URL('../', import.meta.url))
const dest=path.resolve(process.argv[2]||path.join(root,'dist/prototype'))
const result=await build({root,configFile:false,envDir:false,publicDir:false,
  build:{write:false,cssCodeSplit:false,lib:{entry:path.resolve(root,'src/desktop/src/prototype/main.tsx'),formats:['iife'],name:'AgentHubPreview'}},
  define:{'process.env.NODE_ENV':'"production"'}
})
const out=(Array.isArray(result)?result[0]:result).output
const js=out.find(c=>c.type==='chunk').code
const css=out.find(c=>c.fileName.endsWith('.css')).source
await mkdir(dest,{recursive:true})
const file=path.join(dest,'AgentHub.html')
const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; script-src &apos;unsafe-inline&apos;; style-src &apos;unsafe-inline&apos;; img-src data:; form-action &apos;none&apos;"><link rel="icon" href="data:,"><title>AgentHub · 协作工作台</title><style>'+css+'</style><body><div id="root"></div><script>'+js.replaceAll('</script','<\\/script')+'</script></body></html>'
await writeFile(file,html)
console.log('Saved',file)
