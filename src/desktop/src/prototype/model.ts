// Local-only reference flow. The desktop bridge is intentionally absent.
export const names = { codex: 'Codex', wb: 'WorkBuddy', dsh: 'DSH', doubao: '豆包' }
export type Key = keyof typeof names
export const keys = Object.keys(names) as Key[]
export type Quota = { left: number | null; total: number; week?: number; reset: string; source: string }
export type Accounts = Record<Key, Quota>
export const defaults: Accounts = {
  codex: { left:72, total:100, week:48, reset:'今日 18:30', source:'演示样例' },
  wb: { left:160, total:2000, reset:'明日 00:00', source:'演示样例' },
  dsh: { left:68, total:100, reset:'明日 00:00', source:'演示样例' },
  doubao: { left:null, total:100, reset:'', source:'暂无数据' }
}
export function level(q: Quota) {
  if (q.left === 0 || q.week === 0) return 'empty'
  if (q.left === null) return 'unknown'
  return Math.min(q.left / q.total, (q.week ?? 100)/100) <= 0.15 ? 'low' : 'ok'
}
export function balance(k: Key, q: Quota) {
  return q.left === null ? '未知' : (k==='wb' ? q.left.toLocaleString()+' 积分' : (k==='codex'?'5h ':'')+q.left+'%'+(q.week!==undefined?' · 周 '+q.week+'%':''))
}
export type Phase = 'idle'|'draft'|'sent'|'running'|'review'|'done'
export const statuses: Record<Phase,string> = { idle:'待分配',draft:'待派发',sent:'待接收',running:'进行中',review:'待验收',done:'已通过' }
export type Slot = {
  id:string; key:Key|null; attached:boolean; phase:Phase; title:string; rule:string
  version:number; manualEdit?:boolean; resumeOnRecovery?:boolean; pause:''|'manual'|'quota'; note:string; output:string; steps:string[]; completed:number
}
export type Entry = { actor:string; time:string; label:string; text:string; slotId:string; version:number; file?:string }
export type Project = {
  id:string; name:string; main:Slot; workers:Slot[]; goal:string; messages:{text:string;actor:string}[]
  log:Entry[]; draft:string; view:{x:number;y:number;z:number}
}
export type Workspace = { active:string; projects:Project[]; accounts:Accounts }
export const uid = () => crypto.randomUUID()
export const blank = (key:Key|null=null):Slot => ({id:uid(),key,attached:!!key,phase:'idle',title:'',rule:'',version:1,pause:'',note:'',output:'',steps:[],completed:0})
export function create(name:string):Project {
  return {id:uid(),name,main:{...blank(),id:'main'},workers:[],goal:'',messages:[],log:[],draft:'',view:{x:0,y:0,z:1}}
}
export const all = (p:Project) => [p.main,...p.workers]
export const who = (s:Slot) => s.key ? names[s.key] : s.id==='main'?'主 Agent':'执行者'
export const occupied = (p:Project,k:Key) => all(p).some(s=>s.key===k&&s.attached)
export const finished = (p:Project) => (p.workers.some(w=>w.phase==='done')||p.log.some(e=>e.label==='验收通过'))&&p.workers.every(w=>w.phase==='done'||w.phase==='idle')
export const submitted = (s:Slot) => s.phase==='review'||s.phase==='done'
export const canWork = (s:Slot, a:Accounts) => !!s.key && s.attached && !s.pause && level(a[s.key])!=='empty'
export function label(s:Slot, a:Accounts) {
  if (!s.attached && submitted(s)) return statuses[s.phase]+' · 已移出'
  if (!s.attached) return s.key?'已移出':'待接入'
  if(s.phase==='done'||s.phase==='review') return statuses[s.phase]
  if(s.pause==='manual') return '人工接管'
  if(s.pause==='quota'||(s.key&&level(a[s.key])==='empty')) return '等待额度'
  return s.id==='main'?'已接入':statuses[s.phase]
}
export function record(p:Project,s:Slot,title:string,text:string,file?:string,actor=who(s)) {
  p.log.push({actor,time:new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false}),label:title,text,slotId:s.id,version:s.version,file})
}
export function checkpoint(p:Project,s:Slot) {
  const plan = p.workers.filter(w=>w.title).map(w=>[who(w),w.title,'v'+w.version,statuses[w.phase],w.completed+'/'+w.steps.length,w.attached?'':'已移出',w.pause==='manual'?'人工接管':w.pause?'等待额度':'',w.rule,w.note].filter(Boolean).join(' · ')).join('\n')
  return [p.name+' / '+who(s)+' / v'+s.version,p.goal||'尚未下达目标',
    s.id==='main'?[plan,...p.messages.filter(m=>!m.actor).map(m=>'补充要求　'+m.text)].join('\n'):s.title, s.rule&&'验收要求　'+s.rule,
    ...s.steps.map((v,i)=>(i<s.completed?'已完成　':'待继续　')+v),s.note&&'补充要求　'+s.note,s.output&&'上次交付\n'+s.output
  ].filter(Boolean).join('\n')
}
export function detach(p:Project,s:Slot) {
  if (!s.attached) return
  record(p,s,'移出至桌面',checkpoint(p,s))
  s.resumeOnRecovery=false
  s.attached=false
}
export function connect(p:Project,s:Slot,k:Key,a:Accounts) {
  if(occupied(p,k)) throw Error('该窗口已在画布上，请先移出或选择其他窗口。')
  const old = s.key
  const action = !old?'接入':old===k?'重新接入':'转交'
  const memo=checkpoint(p,s)
  if(old && old!==k) {
    if(level(a[k])==='empty')throw Error('目标平台已耗尽，请先更新额度或改选其他平台。')
    if(s.id!=='main' && submitted(s)) throw Error('该交付已留档，请重新接入原平台查看。')
    s.version++
    if(s.phase==='running'||s.phase==='sent') s.phase='draft'
    s.pause='';s.manualEdit=false;s.resumeOnRecovery=false
  }
  s.key=k; s.attached=true
  if(!submitted(s)&&!s.pause&&level(a[k])==='empty')s.pause='quota'
  record(p,s,action+(old&&old!==k?'自 '+names[old]:''),memo)
}
export function propose(p:Project,s:Slot,i:number) {
  const types = ['方案梳理','验收用例','内容校核','结果复盘']
  s.phase='draft'
  s.title=types[i%types.length]
  s.rule=['列出目标、实施步骤与预期结果','覆盖主流程、失败恢复和边界条件','逐项检查表述、来源和前后一致性','对照目标核验完成情况并列出遗留问题'][i%types.length]
  s.steps=['核对项目目标','完成'+s.title,'按验收要求自查']
}
export function startPlan(p:Project,goal:string) {
  p.goal=goal; p.draft=''
  p.workers.forEach((s,i)=>{if(s.attached&&s.phase==='idle')propose(p,s,i)})
  record(p,p.main,'生成计划',checkpoint(p,p.main),'任务计划.md')
}
export function dispatch(p:Project,s:Slot,a:Accounts) {
  if(s.phase!=='draft'||!s.title.trim()||!s.rule.trim()||!canWork(s,a)||!canWork(p.main,a)) throw Error('检查主 Agent、执行者、额度和工作单后再派发。')
  s.phase='sent'
  record(p,p.main,'派发给 '+who(s),checkpoint(p,s))
}
export function advance(p:Project,s:Slot,a:Accounts) {
  if(!canWork(s,a)) throw Error('当前执行者已暂停或不可用。')
  if(s.phase==='sent'){s.phase='running';record(p,s,'已接收工作单',checkpoint(p,s));return}
  if(s.phase!=='running') throw Error('仅接受进行中的工作单。')
  if(s.completed<s.steps.length-1){s.completed++;record(p,s,'完成'+s.steps[s.completed-1],checkpoint(p,s));return}
  s.completed=s.steps.length; s.phase='review'
  s.output=[s.title+' · v'+s.version,p.goal,'核对范围\n'+s.rule,...s.steps.map(v=>'✓  '+v),s.note&&'本轮调整\n'+s.note,'演示交付仅用于验证流程，未运行外部平台。'].filter(Boolean).join('\n\n')
  record(p,s,'提交验收',s.output,s.title+'-v'+s.version+'.md')
}
export function review(p:Project,s:Slot,a:Accounts,reason?:string) {
  if(!canWork(p.main,a)||s.phase!=='review') throw Error('主 Agent 暂不可用或交付已处理。')
  if(reason!==undefined){
    if(!reason.trim())throw Error('请填写退回原因。')
    record(p,s,'退回修改',reason,undefined,who(p.main))
    s.version++;s.note=reason;s.phase='draft';s.completed=Math.max(0,s.steps.length-1)
  } else {
    s.phase='done';record(p,s,'验收通过',s.title+' · v'+s.version,undefined,who(p.main))
    if(finished(p))record(p,p.main,'项目验收完成',checkpoint(p,p.main),'验收汇总.md')
  }
}
export function toggleTakeover(p:Project,s:Slot,a:Accounts,comment:string){
  const resume=s.pause==='manual'
  if(!s.attached||!s.key||s.phase!=='running'||s.pause==='quota'||(resume&&level(a[s.key])==='empty')) throw Error('请先核对执行状态与额度。')
  if(comment.trim()){s.manualEdit=true;s.note=[s.note,comment.trim()].filter(Boolean).join('\n')}
  if(!resume)s.pause='manual'
  else{
    s.pause=''
    if(s.manualEdit){s.phase='draft';s.version++}
    s.manualEdit=false
  }
  record(p,s,resume?'恢复协同':'人工接管',checkpoint(p,s))
}
export function updateQuota(state:Workspace,k:Key,q:Quota,verifiedRecovery=false) {
  if(!Number.isFinite(q.total)||q.total<=0||q.week!==undefined&&(!Number.isFinite(q.week)||q.week<0||q.week>100))throw Error('总量或周额度超出范围。')
  if(q.left!==null && (!Number.isFinite(q.left)||q.left<0||q.left>q.total))throw Error('余额超出范围。')
  state.accounts[k]=q
  for(const p of state.projects)for(const s of all(p)) {
    if(s.key!==k||!s.attached||submitted(s))continue
    if(verifiedRecovery&&level(q)==='ok'&&s.pause==='quota'&&s.resumeOnRecovery&&p.id===state.active){
      s.pause='';s.resumeOnRecovery=false
      record(p,s,'额度恢复，从断点继续',checkpoint(p,s))
    }
    if(level(q)!=='empty'||s.pause)continue
    s.pause='quota';record(p,s,'额度用尽，暂停',checkpoint(p,s))
  }
}
export function switchProject(state:Workspace,nextId:string) {
  if(state.active===nextId)return
  if(!state.projects.some(p=>p.id===nextId))throw Error('找不到目标项目。')
  const previous=state.projects.find(p=>p.id===state.active)
  if(previous)for(const s of all(previous)){
    if(!s.resumeOnRecovery)continue
    s.resumeOnRecovery=false
    record(previous,s,'切换项目，取消自动续跑',checkpoint(previous,s))
  }
  state.active=nextId
}
export function seed():Workspace {
  const p=create('片刻 · 对话体验优化')
  p.main={...blank('codex'),id:'main'}
  p.goal='优化「小满」对话结束后的体验，让用户能把这次对话记进日记，下次再接着聊。'
  const w:Slot={...blank('wb'),phase:'running',title:'对话与日记衔接',rule:'保存前能修改摘要，取消不写入，保存后能在日记中找到这段对话。',steps:['梳理对话结束的操作入口','补齐保存和取消分支','核对日记回看路径'],completed:1}
  const d:Slot={...blank('dsh'),phase:'review',title:'会话恢复验收清单',rule:'覆盖主动退出、意外中断、重复点击三种场景。',steps:['主动退出','意外中断','重复点击'],completed:3,
    output:'会话恢复验收清单 · v1\n\n01　主动退出\n用户从对话返回，草稿保留。再次进入时定位到最后一条消息。\n\n02　意外中断\n离线时保存待发内容，联网后由用户确认重试，同一条消息只写入一次。\n\n03　重复点击\n第一次保存后按钮禁用，日记列表只新增一条记录。'}
  p.workers=[w,d]
  record(p,p.main,'生成计划',checkpoint(p,p.main),'任务计划.md')
  record(p,w,'提交阶段产出','对话结束 → 预览摘要 → 编辑或取消 → 确认保存 → 在日记中回看。\n取消保留原对话，日记不新增记录。','交互流程草稿.md')
  record(p,d,'提交验收',d.output,'会话恢复验收清单.md')
  p.log.forEach((e,i)=>e.time=['10:12','10:26','10:38'][i])
  return {active:p.id,projects:[p],accounts:structuredClone(defaults)}
}
