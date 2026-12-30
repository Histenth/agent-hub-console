import type { DesktopTaskPane } from '../../../shared/desktop'
export const platforms = { codex:'Codex', workbuddy:'WorkBuddy', dsh:'DSH', doubao:'豆包' }
type BuiltIn = keyof typeof platforms
export type Key = BuiltIn | `app-${string}`
export const platformType=(k:Key):BuiltIn|'other'=>k in platforms?k as BuiltIn:'other'
export const displayName=(k:Key,a:Wallet)=>a[k].name??platforms[k as BuiltIn]
export function register(a:Wallet,input:string):Key {
  const name=input.trim()
  if(!name||name.length>30)throw Error('请输入 1 至 30 个字符的平台名称')
  if((Object.keys(a) as Key[]).some(k=>displayName(k,a).toLowerCase()===name.toLowerCase()))throw Error('平台已存在，请直接选择')
  const k:Key=`app-${uid()}`
  a[k]={name,left:null,total:100,reset:'未知',source:'未核实'}
  return k
}
export const keys=Object.keys(platforms) as Key[]
export type Credit={ name?:string; left:number|null; total:number; week?:number; reset:string; source:string }
export type Wallet=Record<Key,Credit>
export const initial:Wallet={
  codex:{left:72,week:48,total:100,reset:'5 小时窗口 18:30 · 周期重置时间未知',source:'演示'},
  workbuddy:{left:160,total:2000,reset:'明日 00:00',source:'演示'},
  dsh:{left:68,total:100,reset:'明日 00:00',source:'演示'},
  doubao:{left:null,total:100,reset:'未知',source:'未核实'}
}
export function level(q:Credit){
  if(q.left===0||q.week===0)return 'zero'
  if(q.left===null)return 'unknown'
  return Math.min(q.left/q.total,(q.week??100)/100)<=.15?'low':'ok'
}
export function balance(k:Key,q:Credit){
  if(q.left===null)return '未知'
  return k==='workbuddy'?q.left.toLocaleString('zh-CN')+' 积分':k==='codex'?'5h '+q.left+'% · 周 '+(q.week??'—')+'%':q.left+'%'
}
export const phases={idle:'待分配',draft:'待派发',sent:'待接收',running:'进行中',review:'待验收',done:'已通过'}
export interface Slot extends DesktopTaskPane{
  key:Key|null;phase:keyof typeof phases;steps:string[];step:number;version:number
  pause:''|'manual'|'quota';auto:boolean;brief:string;accept:string;feedback:string;result:string
}
export interface Log{time:string;title:string;actor:string;detail:string;slot:string;version:number}
export interface Job{id:string;title:string;goal:string;panes:Slot[];log:Log[];draft:string}
export interface State{jobs:Job[];active:string;wallet:Wallet}
export const uid=()=>crypto.randomUUID()
export const blank=(main=false):Slot=>({id:uid(),role:main?'main':'worker',key:null,windowId:null,platformId:'unknown',platformName:'',title:'',sessionId:null,addedAt:new Date().toISOString(),takeoverAt:null,phase:'idle',steps:[],step:0,version:1,pause:'',auto:false,brief:'',accept:'',feedback:'',result:''})
export const fresh=(title:string):Job=>({id:uid(),title,goal:'',panes:[blank(true)],log:[],draft:''})
export const job=(db:State)=>db.jobs.find(x=>x.id===db.active)!
export const occupied=(p:Job,k:Key)=>p.panes.some(s=>s.windowId===k)
export const submitted=(s:Slot)=>s.phase==='review'||s.phase==='done'
export const available=(s:Slot,a:Wallet)=>!!s.windowId&&!!s.key&&!s.pause&&level(a[s.key])!=='zero'
export const complete=(p:Job)=>p.log.some(x=>x.title==='验收通过')&&p.panes.slice(1).every(x=>['done','idle'].includes(x.phase))
export const status=(s:Slot)=>!s.windowId?(s.key?'已移出':'待接入'):submitted(s)?phases[s.phase]:s.pause==='manual'?'人工接管':s.pause?'等待额度':s.role==='main'?'已接入':phases[s.phase]
export const summary=(p:Job,s:Slot):string=>[p.goal||'尚未下达目标',s.platformName+' · v'+s.version,s.role==='main'?p.panes.slice(1).filter(x=>x.brief).map(x=>[x.platformName,x.brief,'v'+x.version,status(x),x.step+'/'+x.steps.length,x.accept,x.feedback].filter(Boolean).join(' · ')).join('\n'):s.brief,s.accept&&'验收要求　'+s.accept,...s.steps.map((v,i)=>(i<s.step?'已完成　':'待继续　')+v),s.feedback&&'调整要求　'+s.feedback,s.result&&'最近交付　'+s.result].filter(Boolean).join('\n')
export function log(p:Job,s:Slot,title:string,detail=summary(p,s)){
  p.log.unshift({time:new Date().toTimeString().slice(0,5),actor:s.platformName||'工作台',slot:s.id,title,detail,version:s.version})
}
export function plan(p:Job,s:Slot){
  if(!p.goal||!s.key||s.role==='main'||s.phase!=='idle')return
  const i=(p.panes.indexOf(s)-1)%3
  s.brief=['方案设计','验收清单','内容校核'][i]
  s.accept=['明确目标、关键步骤和交付结果','覆盖成功、失败和恢复流程','核查要点和证据，列出遗漏'][i]
  s.steps=['核对任务目标','完成'+s.brief,'核对验收要求']
  s.phase='draft'
}
export const reserved=(p:Job,k:Key)=>p.panes.find(t=>!t.windowId&&t.key===k&&(t.role==='main'||t.phase!=='done'&&t.phase!=='idle'))
export function connect(p:Job,s:Slot,k:Key,a:Wallet){
  if(!Object.hasOwn(a,k))throw Error('平台不存在')
  const previous=reserved(p,k)
  if(previous&&previous.id!==s.id)throw Error('原窗口仍有工作，请先在原位重新接入或转交。')
  if(occupied(p,k))throw Error('该窗口已在画布中，请选另一个。')
  if(s.key&&s.key!==k){
    if(submitted(s))throw Error('已提交的版本只能重新接入原平台。')
    if(level(a[k])==='zero')throw Error('目标平台额度已用尽。')
    log(p,s,'转交给 '+displayName(k,a))
    s.version++;s.pause='';s.auto=false
    if(s.phase!=='idle')s.phase='draft'
  }
  s.windowId=s.key=k
  s.platformId=platformType(k)
  s.platformName=s.title=displayName(k,a)
  s.sessionId=p.id+'/'+k
  if(level(a[k])==='zero'&&!submitted(s)&&!s.pause)s.pause='quota'
  plan(p,s);log(p,s,'接入'+(s.role==='main'?'主窗格':'执行窗格'))
}
export function detach(p:Job,s:Slot){
  if(!s.windowId)return
  log(p,s,'移出到桌面');s.windowId=null;s.auto=false
}
export function switchJob(db:State,id:string){
  if(!db.jobs.some(x=>x.id===id))throw Error('任务不存在')
  if(db.active!==id)job(db).panes.forEach(s=>{s.auto=false})
  db.active=id
}
export function changeQuota(db:State,k:Key,q:Credit,verified=false){
  if(!Number.isFinite(q.total)||q.total<=0||q.left!==null&&(!Number.isFinite(q.left)||q.left<0||q.left>q.total)||q.week!==undefined&&(!Number.isFinite(q.week)||q.week>100||q.week<0))throw Error('请核对额度范围')
  db.wallet[k]={...q,name:db.wallet[k].name}
  for(const p of db.jobs)for(const s of p.panes){
    if(s.windowId!==k||submitted(s))continue
    if(level(q)==='zero'&&!s.pause){s.pause='quota';log(p,s,'额度耗尽，保存进度')}
    if(verified&&level(q)==='ok'&&s.auto&&s.pause==='quota'&&s.phase==='running'&&p.id===db.active){
      s.pause='';s.auto=false;log(p,s,'已核实额度，继续本单')
    }
  }
}
export function send(p:Job,s:Slot,a:Wallet,confirmed:boolean){
  const lead=p.panes[0]
  if(!p.panes.includes(s)||s.role!=='worker'||s.phase!=='draft'||!s.brief.trim()||!s.accept.trim()||!available(lead,a)||!available(s,a))throw Error('请检查双方的接入、暂停和额度状态')
  if(!confirmed&&[s,lead].some(t=>level(a[t.key!])!=='ok'))throw Error('请先确认本单额度风险')
  s.phase='sent';log(p,s,'派发工作单')
}
export function advance(p:Job,s:Slot,a:Wallet){
  if(!p.panes.includes(s)||!available(s,a))throw Error('当前步骤已暂停')
  if(s.phase==='sent'){s.phase='running';log(p,s,'接收工作单');return}
  if(s.phase!=='running')throw Error('工作单尚未接收或已经交付')
  s.step++
  if(s.step<s.steps.length){log(p,s,'已完成 · '+s.steps[s.step-1]);return}
  s.phase='review'
  s.result=[s.brief+' · v'+s.version,s.accept,...s.steps.map(x=>'✓  '+x),s.feedback&&'本次修改　'+s.feedback,'流程演示 · 请在正式版核对真实成果'].filter(Boolean).join('\n')
  log(p,s,'提交'+s.brief,s.result)
}
export function review(p:Job,s:Slot,a:Wallet,feedback?:string){
  if(!p.panes.includes(s)||!available(p.panes[0],a)||s.phase!=='review')throw Error('请先恢复主 Agent 或检查版本')
  if(feedback!==undefined){
    if(!feedback.trim())throw Error('请填写修改意见')
    s.feedback=feedback.trim();log(p,s,'退回修改');s.version++;s.step=Math.max(0,s.steps.length-1)
    s.phase='draft';if(level(a[s.key!])==='zero')s.pause='quota'
  }else{
    s.phase='done';log(p,s,'验收通过')
    if(complete(p))log(p,p.panes[0],'验收汇总')
  }
}
export function seed():State{
  const p=fresh('片刻 · 对话体验优化'),wallet=structuredClone(initial)
  const w=blank(),d=blank();p.panes.push(w,d)
  connect(p,p.panes[0],'codex',wallet);connect(p,w,'workbuddy',wallet);connect(p,d,'dsh',wallet)
  p.goal='优化「小满」对话结束后的体验，让用户能把这次对话记进日记，下次再接着聊。'
  Object.assign(w,{brief:'对话与日记衔接',phase:'running',step:1,steps:['梳理对话结束的入口','补齐保存和取消分支','核对日记回看路径'],accept:'保存前可编辑，取消后不写入，保存后可在日记中找到原对话。'})
  Object.assign(d,{brief:'会话恢复验收清单',phase:'review',step:3,steps:['主动退出','意外中断','重复保存'],accept:'覆盖主动退出、意外中断与重复保存。',result:'01　主动退出\n保留未发送的草稿，回来时回到最后一条消息。\n\n02　意外中断\n恢复网络后由用户确认重试，同一条消息只写一次。\n\n03　重复保存\n首次保存后按钮禁用，日记只新增一条。'})
  p.log=[];log(p,p.panes[0],'拆分两项工作');log(p,w,'完成入口梳理');log(p,d,'提交验收清单',d.result)
  p.log.forEach((e,i)=>e.time=['10:38','10:26','10:12'][i])
  return {jobs:[p],active:p.id,wallet}
}
