import {test,after} from 'node:test'
import assert from 'node:assert/strict'
import {buildSync} from 'esbuild'
import {createRequire} from 'node:module'
import {writeFileSync,mkdtempSync,unlinkSync,rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

// Exercise the actual production pane header without launching Electron or touching any window.
const dir=mkdtempSync(join(tmpdir(),'ah-pane-test-')),output=join(dir,'render.cjs')
after(()=>{unlinkSync(output);rmdirSync(dir)})
const bundle=buildSync({
  write:false,
  stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { TaskCanvas } from './src/desktop/src/components/TaskCanvas'
    export function render(opts){
      const pane={id:'main',role:'main',windowId:'w',platformId:'workbuddy',platformName:'WorkBuddy',title:'示例'}
      const empty=new Set(),main=new Set(['main'])
      return renderToStaticMarkup(<TaskCanvas
        task={{id:'t',panes:[pane]}} windows={opts.closed?[]:[{windowId:'w'}]} bridge={{}}
        preview={{header:()=> 'DEMO-ONLY',active:()=>true,content:()=> 'DEMO-ONLY'}}
        pan={{x:0,y:0}} zoom={1}
        mirroredPaneIds={opts.started?main:empty} mirrorEligiblePaneIds={opts.eligible?main:empty}
        mirrorFrames={opts.frame?{main:{dataUrl:'data:image/png;base64,AA=='}}:{}} mirrorCursors={{}}
        nativeViewPaneIds={opts.fallback?main:empty} />)
    }
  `},
  jsx:'automatic',outfile:output,bundle:true,platform:'node',format:'cjs',define:{'process.env.NODE_ENV':'"production"'}
})
writeFileSync(output,bundle.outputFiles[0].contents)
const {render}=createRequire(import.meta.url)(output)
test('原生窗口与演示入口隔离，不以窗口枚举冒充在线',()=>{
 const html=render({})
 assert.match(html,/原生窗口/);assert.doesNotMatch(html,/DEMO-ONLY|实时可操作|>在线</)
})
test('镜像服务启动后首帧前仍显示等待，不承诺可输入',()=>{
 for(const state of [{eligible:true},{started:true}]){
   const html=render(state)
   assert.match(html,/等待画面/);assert.doesNotMatch(html,/镜像画面|实时可操作/)
 }
})
test('有画面只确认收到图像，断开优先于缓存内容',()=>{
 const html=render({started:true,frame:true})
 assert.match(html,/镜像画面/);assert.doesNotMatch(html,/实时可操作/)
 assert.match(render({started:true,frame:true,closed:true}),/已断开/)
})
test('原生视图降级不伪装镜像画面',()=>{
 const html=render({eligible:true,fallback:true})
 assert.match(html,/原生窗口/);assert.doesNotMatch(html,/镜像画面|实时可操作|DEMO-ONLY/)
})
