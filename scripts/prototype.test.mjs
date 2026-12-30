import test from 'node:test'
import assert from 'node:assert/strict'
import {
  advance, blank, canWork, checkpoint, connect, create, detach, dispatch, finished, level,
  review, seed, startPlan, switchProject, toggleTakeover, updateQuota
} from '../src/desktop/src/prototype/model.ts'

function fixture() {
  const state=seed(), p=state.projects[0]
  const [w,d]=p.workers, a=state.accounts
  const quota=(k,n,verified=false)=>updateQuota(state,k,{...a[k],left:n},verified)
  return {state,p,w,d,a,quota}
}
test('新建 → 自选主平台 → 派发与接收区分 → 交付与验收分开',()=>{
  const p=create('空白'), {a}=fixture(), w=blank()
  assert.equal(p.main.key,null)
  p.workers.push(w)
  connect(p,w,'codex',a)
  connect(p,p.main,'dsh',a)
  startPlan(p,'核验恢复路径')
  dispatch(p,w,a)
  assert.equal(w.phase,'sent')
  assert.throws(()=>dispatch(p,w,a))
  advance(p,w,a)
  assert.equal(w.phase,'running')
  w.steps.forEach(()=>advance(p,w,a))
  assert.equal(w.phase,'review')
  assert.equal(finished(p),false)
  review(p,w,a)
  assert.equal(finished(p),true)
  assert.throws(()=>review(p,w,a))
  assert.equal(p.log.at(-1).file,'验收汇总.md')
  detach(p,w)
  p.workers=[]
  assert.equal(finished(p),true)
})
test('移出暂停，原窗重连保留版本和完成项，重复接入被拦截',()=>{
  const {p,w,a}=fixture()
  detach(p,w)
  assert.throws(()=>advance(p,w,a))
  assert.throws(()=>connect(p,w,'codex',a))
  connect(p,w,'wb',a)
  assert.equal(w.version,1)
  assert.equal(w.completed,1)
  advance(p,w,a)
  assert.equal(w.completed,2)
})
test('主窗移出允许已接单任务推进，恢复前拦住验收和新派发',()=>{
  const {p,w,d,a}=fixture()
  detach(p,p.main)
  advance(p,w,a)
  assert.throws(()=>review(p,d,a))
  connect(p,w,'doubao',a)
  assert.throws(()=>dispatch(p,w,a))
  connect(p,p.main,'wb',a)
  assert.equal(p.main.version,2)
  review(p,d,a)
  assert.equal(d.phase,'done')
})
test('已交付可离线验收，转交须先退回，新版本不覆盖旧产物',()=>{
  const {p,d,a}=fixture()
  const old=d.output
  detach(p,d)
  assert.throws(()=>connect(p,d,'doubao',a))
  assert.throws(()=>review(p,d,a,' '))
  review(p,d,a,'补充测试')
  assert.equal(d.version,2)
  assert.throws(()=>review(p,d,a))
  connect(p,d,'doubao',a)
  dispatch(p,d,a);advance(p,d,a);advance(p,d,a)
  assert.match(d.output,/补充测试/)
  assert.ok(p.log.some(e=>e.text===old&&e.version===1))
})
test('比例阈值、双窗口、未知及非法值互不混淆',()=>{
  const {a,state}=fixture()
  assert.equal(level({...a.wb,left:300}),'low')
  assert.equal(level({...a.wb,left:301}),'ok')
  assert.equal(level(a.doubao),'unknown')
  assert.equal(level({...a.codex,week:0}),'empty')
  assert.equal(level({...a.codex,week:10}),'low')
  assert.throws(()=>updateQuota(state,'codex',{...a.codex,week:101}))
  assert.throws(()=>updateQuota(state,'wb',{...a.wb,left:-1}))
})
test('额度耗尽仅暂停关联工作单，转交只做草稿，旧平台恢复不抢回',()=>{
  const {p,w,d,a,quota}=fixture()
  quota('wb',0)
  assert.throws(()=>advance(p,w,a))
  assert.equal(canWork(p.main,a),true)
  review(p,d,a)
  quota('doubao',0)
  assert.throws(()=>connect(p,w,'doubao',a))
  quota('doubao',90)
  w.resumeOnRecovery=true
  connect(p,w,'doubao',a)
  quota('wb',800,true)
  assert.equal(w.key,'doubao')
  assert.equal(w.phase,'draft')
  assert.equal(w.version,2)
  assert.equal(w.completed,1)
  assert.match(checkpoint(p,w),/已完成.*梳理/)
  assert.throws(()=>advance(p,w,a))
})
test('自动续跑只认勾选且已核实的健康额度，移出后授权失效',()=>{
  const {p,w,a,quota}=fixture()
  quota('wb',0);quota('wb',700,true)
  assert.equal(canWork(w,a),false)
  w.resumeOnRecovery=true
  quota('wb',1500);quota('wb',null,true);quota('wb',1,true)
  assert.equal(canWork(w,a),false)
  quota('wb',800,true)
  assert.equal(canWork(w,a),true)
  assert.equal(w.completed,1)
  quota('wb',0);w.resumeOnRecovery=true;detach(p,w)
  quota('wb',1800,true);connect(p,w,'wb',a)
  assert.equal(canWork(w,a),false)
  assert.equal(w.resumeOnRecovery,false)
})
test('人工接管优先于额度恢复，仅修改要求时才创建新版本',()=>{
  const {p,w,a,quota}=fixture()
  w.note='已有补充'
  toggleTakeover(p,w,a,'')
  quota('wb',0)
  assert.throws(()=>toggleTakeover(p,w,a,''))
  quota('wb',2000,true)
  assert.equal(w.pause,'manual')
  toggleTakeover(p,w,a,'')
  assert.equal(w.version,1)
  toggleTakeover(p,w,a,'修改保存步骤')
  toggleTakeover(p,w,a,'')
  assert.equal(w.version,2)
  assert.equal(w.phase,'draft')
  assert.equal(w.completed,1)
})
test('跨项目共享账户，未激活项目保持暂停',()=>{
  const {state,p,w,quota}=fixture()
  const alt=structuredClone(p);alt.id='other'
  state.projects.push(alt)
  quota('wb',0)
  assert.equal(alt.workers[0].pause,'quota')
  alt.workers[0].resumeOnRecovery=w.resumeOnRecovery=true
  quota('wb',900,true)
  assert.equal(w.pause,'')
  assert.equal(alt.workers[0].pause,'quota')
})
test('离开项目再回来也不会恢复之前的自动续跑授权',()=>{
  const {state,p,w,quota}=fixture()
  const alt=create('新项目');state.projects.push(alt)
  quota('wb',0);w.resumeOnRecovery=true
  switchProject(state,alt.id);switchProject(state,p.id)
  quota('wb',1500,true)
  assert.equal(w.pause,'quota')
  assert.equal(w.resumeOnRecovery,false)
})
