import test from 'node:test'
import assert from 'node:assert/strict'
import {blank,register,seed,job,level,changeQuota,connect,detach,advance,send,review,available,switchJob,fresh} from '../src/desktop/src/flow/model.ts'
function setup(){
 const db=seed(),p=job(db),[lead,w,d]=p.panes,a=db.wallet
 return {db,p,lead,w,d,a,set:(n,v=false)=>changeQuota(db,'workbuddy',{...a.workbuddy,left:n},v)}
}
test('低额边界和非法余额',()=>{
 const {a,set}=setup()
 assert.equal(level(a.doubao),'unknown')
 set(300);assert.equal(level(a.workbuddy),'low')
 set(301);assert.equal(level(a.workbuddy),'ok')
 assert.throws(()=>set(-1));assert.throws(()=>set(2001))
})
test('周额度独立限制，主调度暂停而执行者继续',()=>{
 const {db,p,lead,a,w,d}=setup()
 changeQuota(db,'codex',{...a.codex,week:0})
 assert.equal(available(lead,a),false)
 advance(p,w,a);assert.equal(w.step,2)
 assert.throws(()=>review(p,d,a))
})
test('主窗移出暂停新派发，已接收工作继续',()=>{
 const {p,lead,w,d,a}=setup()
 detach(p,lead);advance(p,w,a);assert.equal(w.step,2)
 assert.throws(()=>review(p,d,a))
 connect(p,w,'doubao',a);assert.throws(()=>send(p,w,a,true))
 connect(p,lead,'workbuddy',a);review(p,d,a);assert.equal(d.phase,'done')
})
test('原窗格保留尺寸，重复接入和已交付转交被阻止',()=>{
 const {p,w,d,a}=setup()
 w.width=650;const id=w.id
 detach(p,w);detach(p,w);assert.throws(()=>connect(p,w,'codex',a))
 connect(p,w,'workbuddy',a);assert.equal(w.width,650);assert.equal(w.id,id)
 detach(p,d);assert.throws(()=>connect(p,d,'doubao',a));review(p,d,a)
})
test('切换任务后自动续跑授权失效',()=>{
 const {db,p,w,set}=setup()
 set(0);w.auto=true
 const other=fresh('other');db.jobs.push(other);switchJob(db,other.id);switchJob(db,p.id)
 set(1500,true);assert.equal(w.pause,'quota');assert.equal(w.auto,false)
})
test('手动录入、低额、人工接管都不会自动恢复',()=>{
 const {w,set}=setup()
 set(0);w.auto=true;set(800);set(2,true);assert.equal(w.pause,'quota')
 set(1900,true);assert.equal(w.pause,'')
 w.pause='manual';set(0);set(2000,true);assert.equal(w.pause,'manual')
})
test('转交后恢复原账户不改变新版本，不允许重复派发',()=>{
 const {p,w,set,a}=setup()
 set(0);w.auto=true;connect(p,w,'doubao',a);set(1800,true)
 assert.equal(w.version,2);assert.equal(w.key,'doubao');assert.equal(w.phase,'draft');assert.equal(w.step,1)
 assert.throws(()=>send(p,w,a,false));send(p,w,a,true);assert.throws(()=>send(p,w,a,true));advance(p,w,a)
 assert.equal(w.phase,'running')
})

test('自选主平台保留名称、会话与未知额度，禁止重名和空名称',()=>{
 const {p,a,lead,db}=setup()
 assert.throws(()=>register(a,'  '));assert.throws(()=>register(a,' CODEX '))
 const k=register(a,' 自选工作台 ')
 assert.throws(()=>register(a,'自选工作台'))
 detach(p,lead);connect(p,lead,k,a)
 assert.equal(lead.platformName,'自选工作台');assert.equal(lead.platformId,'other')
 assert.equal(level(a[k]),'unknown')
 const session=lead.sessionId
 changeQuota(db,k,{left:50,total:100,reset:'未知',source:'手动录入'})
 detach(p,lead);connect(p,lead,k,a)
 assert.equal(lead.sessionId,session);assert.equal(lead.platformName,'自选工作台')
})
test('移出后原会话仍有关联工作，禁止接到其他窗格',()=>{
 const {p,w,a}=setup(),another=blank()
 p.panes.push(another);detach(p,w)
 assert.throws(()=>connect(p,another,'workbuddy',a),/原窗口/)
 assert.equal(another.key,null)
 connect(p,w,'workbuddy',a)
 assert.equal(w.step,1);assert.equal(w.version,1)
})
test('跨任务的同名平台独立会话共享余额，不能跨任务推进',()=>{
 const {p,w,db,a,set}=setup(),q=fresh('另一个项目')
 db.jobs.push(q);connect(q,q.panes[0],'workbuddy',a)
 assert.notEqual(q.panes[0].sessionId,w.sessionId)
 assert.throws(()=>advance(q,w,a));assert.equal(w.step,1)
 set(0);assert.equal(q.panes[0].pause,'quota');assert.equal(w.pause,'quota')
})
test('已移出执行者仍能通过验收，历史保留原交付',()=>{
 const {p,d,a}=setup(),original=d.result
 detach(p,d);review(p,d,a)
 assert.equal(d.phase,'done')
 assert.equal(d.windowId,null)
 assert.ok(p.log.some(e=>e.detail===original))
})
