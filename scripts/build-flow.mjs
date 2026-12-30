import {build} from 'esbuild'
import {writeFile,mkdir} from 'node:fs/promises'
import {resolve,dirname} from 'node:path'
const dest=resolve(process.argv[2]||'../artifacts/ui-v2/AgentHub-Glass.html')
const out=await build({entryPoints:['src/desktop/src/flow/main.tsx'],bundle:true,jsx:'automatic',minify:true,define:{'process.env.NODE_ENV':'"production"'},outfile:'app.js',write:false,legalComments:'inline'})
const get=ext=>out.outputFiles.find(f=>f.path.endsWith(ext)).text
await mkdir(dirname(dest),{recursive:true})
await writeFile(dest,`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'"><link rel="icon" href="data:,"><title>AgentHub · 协作工作台交互演示</title><style>${get('.css')}</style></head><body><div id="root"></div><script>${get('.js').replaceAll('</script','<\\/script')}</script></body></html>`)
console.log(dest)
