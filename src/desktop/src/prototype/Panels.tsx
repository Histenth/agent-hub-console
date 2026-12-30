import { useState,useEffect } from 'react'
import { ArrowRight, Check, ChevronRight, Copy, Plus, LogOut } from 'lucide-react'
import type { ReactNode } from 'react'
import { useHub,Mark,Dialog,Summary } from './hub'
import { all,balance,canWork,checkpoint,create,detach,dispatch,finished,keys,label,level,names,occupied,record,review,startPlan,updateQuota,who,submitted,toggleTakeover,switchProject } from './model'
import type { Key,Slot } from './model'

function Row({children,onClick,disabled=false}:{children:ReactNode;onClick:()=>void;disabled?:boolean}){
 return <button className="row" disabled={disabled} onClick={onClick}>{children}<ChevronRight size={16}/></button>
}
function Input({title,value,set,area=false,limit=120}:{title:string;value:string;set:(v:string)=>void;area?:boolean;limit?:number}){
 return <label>{title}{area?<textarea rows={3} maxLength={limit} value={value} onChange={e=>set(e.target.value)}/>:<input maxLength={limit} value={value} onChange={e=>set(e.target.value)}/>}</label>
}
function CopyText({text}:{text:string}){
 const [status,set]=useState('复制交接内容')
 return <><pre>{text}</pre><button className="btn" onClick={async()=>{try{await navigator.clipboard.writeText(text);set('已复制')}catch{set('请选中上方文字复制')}}}><Copy size={15}/>{status}</button></>
}
function Library(){
 const {p,open,popup:m,pick,a,s}=useHub()
 const [selected,set]=useState<Key|undefined>(m?.key&&!occupied(p,m.key)?m.key:undefined)
 const library=m?.kind==='library'
 const id=m?.id||'new'
 const current=id!=='new'?s:null
 const other=selected&&current?.key&&current.key!==selected
 const locked=current&&submitted(current)
 const slots=[...all(p).filter(x=>!x.attached&&(!submitted(x)||x.key===selected)),{id:'new',key:null,title:''}]
 return <Dialog title={library?'平台库':locked?'重新接入原窗口':current?.key?'重新接入或转交':id==='main'?'选择主 Agent':'选择执行者'}>
  <p className="muted">{library?'演示窗口可通过左侧平台额度列表拖入画布。':locked?'已提交的工作单保留原执行者。可以先查看交付，再决定是否退回。':'选择一个窗口。每个演示窗口在同一项目中只能使用一次。'}</p>
  {keys.map(k=>{
    const q=a[k],active=occupied(p,k),otherLocked=!!locked&&current.key!==k, depleted=!!current?.key&&current.key!==k&&level(q)==='empty'
    return <div className={'choice '+(selected===k?'chosen':'')} key={k}>
     <button disabled={active||otherLocked||depleted} className="platform" onClick={()=>set(k)}><Mark k={k} size={32}/><div><b>{names[k]}</b><small>{active?'已在画布中 · '+balance(k,q):depleted?'额度已耗尽':q.source+' · '+balance(k,q)}</small></div>
     {selected===k&&<Check size={18}/>}</button>
     <button className="link" onClick={()=>open({kind:'quota',key:k,id:all(p).find(t=>t.attached&&t.key===k)?.id})}>额度详情</button>
    </div>
  })}
  {selected&&level(a[selected])!=='ok'&&<p className="notice">{quotaText(selected,a[selected])}</p>}
  {locked&&<Row onClick={()=>open({kind:'review',id})}>查看交付</Row>}
  {!library&&keys.every(k=>occupied(p,k)||level(a[k])==='empty'||locked&&current.key!==k)&&<p className="notice">没有可用的新窗口。请先移出其他窗格中的应用，或在额度详情中更新余额。现有进度会保留。</p>}
  {library&&selected&&slots.map(t=><Row key={t.id} disabled={!!t.key&&t.key!==selected&&level(a[selected])==='empty'} onClick={()=>pick(t.id,selected)}>{t.id==='new'?'添加为执行者':t.id==='main'?'接入主窗格':'接入执行者 · '+(t.title||'空窗格')}</Row>)}
  {!library&&<footer><button className="btn" onClick={()=>open(null)}>取消</button><button className="btn primary" disabled={!selected||occupied(p,selected)} onClick={()=>selected&&pick(id,selected)}>{other?'预览交接':'确认接入'}</button></footer>}
  {library&&!selected&&keys.every(k=>occupied(p,k))&&<p>当前 4 个演示窗口都已使用。可先从窗格标题栏移出一个窗口。</p>}
 </Dialog>
}
function quotaText(k:Key,q:ReturnType<typeof useHub>['a'][Key]){
 const l=level(q)
 return names[k]+' · '+balance(k,q)+'。'+({low:'额度偏低，可继续当前工作、暂停等待或转交剩余步骤。',empty:'可用额度已耗尽，暂停新请求。',unknown:'额度未核实，派发前需确认。',ok:'额度充足。'})[l]
}
function QuotaPanel({k}:{k:Key}){
 const {a,edit,s,popup:m,open}=useHub()
 const q=a[k],v=level(q),id=s.id
 const [amount,amountSet]=useState(q.left?.toString()??'')
 const [weekly,weekSet]=useState(q.week?.toString()??'')
 const [reset,resetSet]=useState(q.reset)
 const [unknown,toggle]=useState(false)
 const active=s.key===k&&s.attached
 const available=active&&!['review','done'].includes(s.phase)
 const ignored=q.week!==undefined&&q.week===0
 const setAmount=(n:number|null,w?:number,source='手动录入')=>edit(id,(project,item,state)=>{
   updateQuota(state,k,{...q,left:n,week:w,reset:reset.trim(),source:source+' · '+new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})},source==='模拟恢复')
 },'额度已更新',false)
 function save(n:number|null,w?:number,source?:string){
  setAmount(n,w,source);open({kind:'quota',key:k,id})
 }
 if(m?.kind==='editQuota')return <Dialog title={names[k]+' · 更新额度'}>
  <p className="muted">仅修改本地演示账户，对本原型内的所有项目生效。</p>
  <form onSubmit={e=>{e.preventDefault();save(unknown?null:Number(amount),k==='codex'&&!unknown?Number(weekly):undefined)}}>
   <label className="check"><input type="checkbox" checked={unknown} onChange={e=>toggle(e.target.checked)}/>暂时无法读取额度</label>
   {!unknown&&<><label>{k==='wb'?'剩余积分，演示总额 2,000':k==='codex'?'5 小时窗口剩余百分比':'剩余百分比'}<input type="number" min="0" max={q.total} step="1" required value={amount} onChange={e=>amountSet(e.target.value)}/></label>
   {k==='codex'&&<label>本周剩余百分比<input type="number" min="0" max="100" step="1" required value={weekly} onChange={e=>weekSet(e.target.value)}/></label>}</>}
   <Input title="下次重置时间，未知可留空" value={reset} set={resetSet} limit={35}/>
   <footer><button className="btn primary">保存额度</button></footer>
  </form>
 </Dialog>
 return <Dialog title={names[k]+' · 平台额度'}>
  <div className="meter"><div className="line"><b>{balance(k,q)}</b><button className="link" onClick={()=>open({kind:'editQuota',key:k,id})}>手动更新</button></div>
   {k==='wb'&&q.left!==null&&<small>共 {q.total.toLocaleString()} 积分 · 剩余 {Number((q.left/q.total*100).toFixed(2))}%</small>}
   {q.left!==null&&<progress aria-label={k==='codex'?'5 小时窗口':'可用额度'} value={q.left} max={q.total}/>}
   {q.week!==undefined&&<progress aria-label="周额度" value={q.week} max={100}/>}
   <small>{q.source}　{(k==='codex'?'5 小时窗口':'预计')+'重置　'+(q.reset||'未知')}</small>
   {k==='codex'&&<small>周额度重置　演示周一 00:00</small>}
  </div>
  <p>{quotaText(k,q)}</p>
  {k==='wb'&&(v==='low'||v==='empty')&&<p className="fine">如已在原应用补充积分，点击「手动更新」录入新余额。这里仅演示，不会扣费或充值。</p>}
  {ignored&&<p className="warn">周额度为零，短时窗口恢复后仍需等待周额度恢复。</p>}
  {available&&<><div className="groupTitle">当前项目 · {s.title||(id==='main'?'主 Agent':'待分配')}</div>
    {s.pause==='quota'?<Row disabled={v==='empty'||v==='unknown'} onClick={()=>edit(id,(p,s)=>{s.pause='';s.resumeOnRecovery=false;record(p,s,'从断点继续',checkpoint(p,s))},'已从原步骤继续')}>从断点继续</Row>:
     !s.pause&&<Row onClick={()=>edit(id,(p,s)=>{s.pause='quota';record(p,s,'暂停等待额度',checkpoint(p,s))},'已保存进度。额度恢复后可在此继续')}>保存进度，等待额度恢复</Row>}
    {s.pause==='quota'&&s.phase==='running'&&<label className="check"><input type="checkbox" checked={!!s.resumeOnRecovery} onChange={e=>edit(id,(p,s)=>{s.resumeOnRecovery=e.target.checked;record(p,s,s.resumeOnRecovery?'允许额度恢复后续跑':'关闭自动续跑',checkpoint(p,s))},'',false)}/>模拟恢复且剩余额度高于 15% 时，自动继续本单</label>}
    {s.pause==='quota'&&<p className="fine">{v==='empty'||v==='unknown'?'可手动更新余额，核实后从断点继续。':'余额已更新，可以从断点继续。'}手动录入不会触发自动续跑。</p>}
    {s.pause==='manual'&&<p className="muted">人工接管中，恢复额度后仍需手动恢复协同。</p>}
    <Row onClick={()=>open({kind:'attach',id})}>{id==='main'?'更换主 Agent 并交接':'转交未完成的步骤'}</Row>
  </>}
  <p className="fine">演示阈值为剩余 15%。仅到达预计重置时间不会继续派发，需核实余额。</p>
  <footer>{v!=='empty'?<button className="btn" onClick={()=>save(0,q.week,'模拟耗尽')}>模拟耗尽</button>:<button className="btn" onClick={()=>save(q.total,k==='codex'?100:undefined,'模拟恢复')}>模拟额度恢复</button>}
   <button className="btn primary" onClick={()=>open(null)}>{v==='low'&&available&&!s.pause?'继续当前任务':'知道了'}</button></footer>
 </Dialog>
}
function Order(){
 const {p,s,open,edit,a}=useHub()
 const [title,setTitle]=useState(s.title)
 const [rule,setRule]=useState(s.rule)
 const [agreed,accept]=useState(false)
 const id=s.id,k=s.key!,lead=p.main.key!
 const risks=keys.filter(key=>(key===k||key===lead)&&level(a[key])!=='ok')
 const blocked= !canWork(s,a)?s:!canWork(p.main,a)?p.main:null
 function keepDraft(){
   edit(id,(_,slot)=>{slot.title=title.trim()||slot.title;slot.rule=rule.trim()||slot.rule},'',false)
 }
 return <Dialog title={'工作单 · v'+s.version}>
   <Summary slot={s}/>
   {s.phase==='draft'?<>
    <Input title="任务名称" value={title} set={setTitle} limit={60}/><Input title="工作内容与验收要求" area value={rule} set={setRule} limit={1000}/>
    {s.note&&<p>调整要求　{s.note}</p>}
    {risks.map(k=><p key={k} className="notice">{quotaText(k,a[k])}</p>)}
    {blocked?<Row onClick={()=>{keepDraft();open(blocked.attached?{kind:'quota',id:blocked.id,key:blocked.key!}:{kind:'attach',id:blocked.id})}}>{who(blocked)} 暂不可用，前往处理</Row>:
     risks.length>0&&<label className="check"><input type="checkbox" checked={agreed} onChange={e=>accept(e.target.checked)}/>已了解额度风险，仍要派发这张工作单</label>}
    <footer><button className="btn" onClick={()=>{keepDraft();open({kind:'attach',id})}}>转交其他平台</button>
     <button className="btn primary" disabled={!!blocked||!title.trim()||!rule.trim()||!!risks.length&&!agreed} onClick={()=>edit(id,(p,s,state)=>{
       s.title=title.trim();s.rule=rule.trim();if(!s.completed)s.steps=['核对目标与输入','完成'+s.title,'按验收要求自查'];dispatch(p,s,state.accounts)
     },'工作单已发出，等待模拟接收')}>确认派发</button></footer>
   </>:<><CopyText text={checkpoint(p,s)}/><footer><button className="btn" onClick={()=>open({kind:s.attached?'menu':'attach',id})}>{s.attached?'窗格操作':'重新接入或转交'}</button></footer></>}
 </Dialog>
}
function Review(){
 const {p,s,a,open,edit}=useHub()
 const [back,toggle]=useState(false)
 const [reason,set]=useState('')
 return <Dialog title={s.title+' · v'+s.version}>
  <div className="line"><Summary slot={s}/><small>{label(s,a)}</small></div>
  <p className="muted">验收要求　{s.rule}</p><pre>{s.output}</pre>
  {s.phase==='review'&&(!canWork(p.main,a)?<Row onClick={()=>open(p.main.attached?{kind:'quota',key:p.main.key!,id:'main'}:{kind:'attach',id:'main'})}>主 Agent 已暂停，先恢复再验收</Row>:<>
   {back&&<Input title="需要修改的内容" area limit={600} value={reason} set={set}/>}
   <p className="fine">在演示中代主 Agent 确认验收结果。退回时保留原交付并生成新版工作单。</p>
   <footer><button className="btn" onClick={()=>toggle(!back)}>{back?'取消退回':'退回修改'}</button>
   <button className="btn primary" disabled={back&&!reason.trim()} onClick={()=>edit(s.id,(p,s,state)=>review(p,s,state.accounts,back?reason:undefined),back?'已退回，请确认新版工作单':'已通过验收')}>{back?'确认退回':'验收通过'}</button></footer></>)}
 </Dialog>
}
function Messages(){
 const {p,a,s,popup:m,edit,open}=useHub()
 const [to,choose]=useState('')
 const [note,change]=useState(m?.text||'')
 const paused=s.pause==='manual'
 if(m?.kind==='pause')return <Dialog title={paused?'恢复协同':'人工接管'}>
  <p>{paused?'保留已完成的步骤。修改要求后，由主 Agent 重新确认工作单。':'暂停这个执行者的自动推进，其他工作单照常运行。'}</p>
  <Input title="补充要求，选填" area limit={600} value={note} set={change}/>
  {s.note&&<pre>{s.note}</pre>}
  {paused&&level(a[s.key!])==='empty'&&<Row onClick={()=>open({kind:'quota',key:s.key!,id:s.id})}>额度已耗尽，查看恢复方式</Row>}
  <footer><button className="btn primary" disabled={paused&&level(a[s.key!])==='empty'} onClick={()=>edit(s.id,(p,s,state)=>toggleTakeover(p,s,state.accounts,note),paused?'已恢复，请检查工作单':'已暂停执行者')}>{paused?'恢复协同':'确认接管'}</button></footer>
 </Dialog>
 const main=p.main, risk=level(a[main.key!])!=='ok'
 return <Dialog title={p.goal?'补充项目要求':'确认下达目标'}>
  {!canWork(main,a)?<Row onClick={()=>open({kind:'quota',key:main.key!,id:'main'})}>主 Agent 暂停中，查看额度</Row>:<>
   {risk&&<p className="notice">{quotaText(main.key!,a[main.key!])}</p>}
   <Input title={p.goal?'补充说明':'项目目标'} area limit={2000} value={note} set={change}/>
   {p.goal&&<label>应用范围<select value={to} onChange={e=>choose(e.target.value)}><option value="">仅记录在主对话中</option>{p.workers.filter(w=>w.attached&&!w.pause&&!['review','done','idle'].includes(w.phase)).map(w=><option key={w.id} value={w.id}>{who(w)} · {w.title}</option>)}</select></label>}
   {to&&<p className="muted">暂停原工作单，保留进度。新版本需要重新派发。</p>}
   <footer><button className="btn primary" disabled={!note.trim()} onClick={()=>edit('main',(p,s)=>{
    if(!p.goal){startPlan(p,note.trim());return}
    const w=p.workers.find(w=>w.id===to)
    if(w){w.note=[w.note,note.trim()].filter(Boolean).join('\n');w.version++;w.phase='draft';record(p,w,'工作单已修订',checkpoint(p,w))}
    p.messages.push({text:note.trim(),actor:''},{text:w?'已保留当前进度，等待确认 '+who(w)+' 的新版工作单。':'已记录补充要求，现有工作单保持不变。',actor:who(s)})
    p.draft=''
   })}>{risk?'了解风险并继续':'确认发送'}</button></footer>
  </>}
 </Dialog>
}

export function Panels(){
 const h=useHub()
 const {p,a,s,edit,open,popup:m,state,pick,expand}=h
 const [name,setName]=useState('')
 if(!m)return null
 const id=s.id,main=id==='main',k=s.key!
 const title=who(s)
 const change=(next:string)=>{edit('main',(_,__,data)=>{switchProject(data,next)});expand('')}
 switch(m.kind){
 case 'new':return <Dialog title="新建项目"><form onSubmit={e=>{
  e.preventDefault()
  if(name.trim())edit('main',(_,__,data)=>{const fresh=create(name.trim());data.projects.unshift(fresh);switchProject(data,fresh.id)})
 }}><Input title="项目名称" value={name} set={setName} limit={48}/><p className="fine">新项目从空白画布开始，可自行选择主 Agent。各项目共用同一组演示额度。</p>
 <footer><button type="button" className="btn" onClick={()=>open(null)}>取消</button><button className="btn primary" disabled={!name.trim()||state.projects.some(x=>x.name===name.trim())}>创建项目</button></footer>
 {state.projects.some(x=>x.name===name.trim())&&<p className="warn">该项目名称已存在</p>}</form></Dialog>
 case 'switch':return <Dialog title="切换项目">{state.projects.map(t=><Row key={t.id} onClick={()=>change(t.id)}><div className="fill">{t.name}<small>{finished(t)?'已完成':t.goal?'协作中':'待规划'}</small></div>{p.id===t.id&&<Check size={17}/>}</Row>)}
 <Row onClick={()=>open({kind:'new'})}><Plus size={17}/>新建项目</Row></Dialog>
 case 'info':return <Dialog title="交互演示"><p>使用本地示例体验协作，不会控制真实软件、发出消息或消耗额度。左侧额度均为样例或手动录入。</p>
 <p>从「新建项目」开始，拖入平台，向主 Agent 输入目标。确认工作单后，在执行者窗格模拟接收、推进和交付。</p>
 <p>点击窗格右上角的「移出」，或将标题栏拖到左下方。点击额度数字可以模拟耗尽和恢复。</p>
 <p className="muted">{h.memory?'浏览器存储不可用，关闭后不保留进度。':'演示内容保存在当前浏览器中，避免输入敏感内容。'}</p>
 <footer><button className="btn" onClick={()=>open({kind:'reset'})}>重置演示</button><button className="btn primary" onClick={()=>open(null)}>知道了</button></footer></Dialog>
 case 'reset':return <Dialog title="重置演示？"><p>清除这个原型内的本地项目与手动额度，恢复「片刻」示例。无法撤销。</p><footer><button className="btn" onClick={()=>open(null)}>取消</button><button className="btn danger" onClick={h.reset}>确认重置</button></footer></Dialog>
 case 'library':case 'attach':return <Library/>
 case 'confirm':return <Dialog title={main?'更换主 Agent':'转交工作单'}>
  <div className="inline"><Mark k={k}/>{title}<ArrowRight size={16}/><Mark k={m.key!}/>{names[m.key!]}</div>
  <p>{main?'原主窗口回到桌面。新主 Agent 接收项目目标和工作单摘要，执行者保持当前状态。':s.phase==='idle'?'替换空闲窗口，原应用保持打开。':'原平台停止推进该工作单并移回桌面。新执行者接收以下摘要，保留已完成步骤，待你确认派发。'}</p>
  <CopyText text={checkpoint(p,s)}/>
  {level(a[m.key!])!=='ok'&&<p className="notice">{quotaText(m.key!,a[m.key!])}</p>}
  <footer><button className="btn" onClick={()=>open(null)}>取消</button><button className="btn primary" disabled={level(a[m.key!])==='empty'} onClick={()=>pick(id,m.key!,true)}>确认交接</button></footer>
 </Dialog>
 case 'remove':return <Dialog title={'将 '+title+' 移出到桌面？'}>
  <p>窗口将回到接入前的位置。原应用保持打开，对话、工作单和交付记录都保留。</p>
  <p className="notice">{main?'暂停新派发和验收。已接单的执行者可以继续并提交成果。':s.phase==='review'||s.phase==='done'?'已提交的内容仍能在主窗格查看和验收。':'暂停该工作单并记录进度。稍后可重新接入，也可以转交未完成的步骤。'}</p>
  <p className="fine">演示仅模拟窗口归还，实际客户端的恢复结果由后端确认。</p>
  <footer><button className="btn" onClick={()=>open(null)}>取消</button>{s.phase!=='review'&&s.phase!=='done'&&<button className="btn" onClick={()=>open({kind:'attach',id})}>{main?'更换主平台':'先转交'}</button>}
  <button className="btn primary" onClick={()=>{expand('');edit(id,detach,'已模拟移出，记录保留在原窗格')}}>移出到桌面</button></footer>
 </Dialog>
 case 'closeSlot':return <Dialog title="移除空窗格？">{s.phase==='review'?<><p>这张工作单已提交，验收通过后可移除窗格。</p><Row onClick={()=>open({kind:'review',id})}>查看交付</Row></>:s.title&&s.phase!=='done'?<><p>这张工作单还未验收。请先重新接入或转交，也可以留在画布上稍后继续。</p>
 <footer><button className="btn primary" onClick={()=>open({kind:'attach',id})}>重新接入</button></footer></>:<><p>只移除这个窗格，历史产出仍在时间线中。</p>
 <footer><button className="btn" onClick={()=>open(null)}>取消</button><button className="btn primary" onClick={()=>{expand('');edit(id,p=>{p.workers=p.workers.filter(x=>x.id!==id)})}}>移除窗格</button></footer></>}</Dialog>
 case 'quota':case 'editQuota':return <QuotaPanel k={m.key!}/>
 case 'order':return <Order/>
 case 'pause':case 'send':case 'note':return <Messages/>
 case 'review':return <Review/>
 case 'handoff':return <Dialog title="会话交接"><CopyText text={checkpoint(p,s)}/><p className="fine">只复制以上摘要。换对话时，先核对接收平台和工作单版本。</p></Dialog>
 case 'menu':return <Dialog title={title+' · 窗格操作'}>
  {!main&&s.title&&<Row onClick={()=>open({kind:s.phase==='review'||s.phase==='done'?'review':'order',id})}>{s.phase==='review'||s.phase==='done'?'查看交付':'查看工作单'}</Row>}
  <Row onClick={()=>open({kind:'quota',id,key:k})}>额度和恢复方式</Row>
  {!main&&s.phase==='running'&&<Row disabled={s.pause==='quota'} onClick={()=>open({kind:'pause',id})}>{s.pause==='manual'?'恢复协同':'人工接管'}</Row>}
  <Row onClick={()=>open({kind:'handoff',id})}>复制会话交接内容</Row>
  {!['review','done'].includes(s.phase)&&<Row onClick={()=>open({kind:'attach',id})}>{main?'更换主 Agent':'转交工作单'}</Row>}
  <Row onClick={()=>open({kind:'remove',id})}><LogOut size={17}/>移出到桌面</Row>
 </Dialog>
 case 'log':return <Dialog title="项目记录">{p.log.length?p.log.map((e,i)=><Row key={i} onClick={()=>open({kind:'history',id:e.slotId,index:i})}><div className="fill"><small>{e.time}　{e.actor} · v{e.version}</small>{e.label}{e.file?' · '+e.file:''}</div></Row>):<p>接入后会在这里保留协作记录。</p>}</Dialog>
 case 'history':{
  const e=p.log[m.index!]
  return <Dialog title={e.file||e.label}><small>{e.time}　{e.actor} · v{e.version}</small><pre>{e.text||e.label}</pre>
    {e.text===s.output&&s.phase==='review'&&s.version===e.version&&<button className="btn primary" onClick={()=>open({kind:'review',id})}>验收交付</button>}</Dialog>
 }
 case 'project':return <Dialog title={p.name}><p>{p.goal||'接入主 Agent 后，输入项目目标。'}</p>
  {all(p).map(t=><Row key={t.id} onClick={()=>{open(null);h.locate(t.id)}}><div className="fill">{who(t)}<small>{t.title|| (t.id==='main'?'主 Agent':'执行者')}</small></div>{label(t,a)}</Row>)}
  <footer><button className="btn" onClick={()=>open({kind:'log'})}>项目记录</button><button className="btn primary" onClick={()=>open({kind:'handoff',id:'main'})}>查看交接内容</button></footer></Dialog>
 }
}
