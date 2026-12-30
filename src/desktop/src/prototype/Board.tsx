import { useEffect,useRef,useState } from 'react'
import type { ReactNode,PointerEvent } from 'react'
import { Plus, ChevronDown, ArrowUp, ArrowRight, LogOut, Maximize2, Minimize2, Ellipsis, Move, Minus, Scan, Hand, PanelLeft, Folder, LayoutGrid, FileText, Circle, TriangleAlert, ChevronRight, CheckCircle2, Layers, X } from 'lucide-react'
import { useHub,Mark,QuotaList,mainStatus } from './hub'
import { balance, canWork, finished, label, level, startPlan, who, advance, submitted } from './model'
import type { Slot } from './model'

function Header(){
 const {p,open,memory,rail,setRail}=useHub()
 return <header className="top"><button className="icon mobile" aria-label="项目进展" onClick={()=>setRail(!rail)}><PanelLeft/></button>
  <button className="brand" onClick={()=>open({kind:'info'})}><Layers size={24}/>AgentHub</button>
  <button className="project" onClick={()=>open({kind:'switch'})}><Folder size={17}/><strong>{p.name}</strong><ChevronDown size={15}/></button>
  <button className="demo" onClick={()=>open({kind:'info'})}>{memory?'仅本次有效':'交互演示'}</button><span className="fill"/>
  <button className="btn plain" aria-label="平台库" onClick={()=>open({kind:'library'})}><LayoutGrid size={17}/><span>平台库</span></button>
  <button className="btn primary" aria-label="新建项目" onClick={()=>open({kind:'new'})}><Plus size={17}/><span>新建项目</span></button>
 </header>
}
function Sidebar(){
 const {p,a,open,rail,setRail,locate,drag}=useHub()
 const workers=p.workers.filter(s=>s.key)
 const outputs=p.log.map((e,i)=>({...e,i})).filter(e=>e.file)
 const complete=finished(p)
 return <><button className={'shade '+(rail?'shown':'')} hidden={!rail} aria-label="收起侧栏" onClick={()=>setRail(false)}/>
 <aside className={rail?'shown':''}>
  <div className="sideBody">
   <div className="line"><h2>项目进展</h2><button className="link" onClick={()=>open({kind:'project'})}>详情</button></div>
   <div className="groupTitle">主 Agent</div>
   <button className="sideRow" onClick={()=>locate('main')}>{p.main.key?<Mark k={p.main.key}/>:<Plus size={16}/>}<b>{who(p.main)}</b><small>{mainStatus(p,a)}</small></button>
   <div className="steps">{['制定计划','派发任务','验收交付'].map((v,i)=>{
    const done=[!!p.goal,complete||workers.some(w=>['sent','running','review','done'].includes(w.phase))&&!workers.some(w=>w.phase==='draft'),complete][i]
    return <div key={v} className={done?'checked':''}>{done?<CheckCircle2/>:<Circle/>}{v}</div>})}</div>
   <div className="groupTitle">执行者</div>
   {workers.length?workers.map(w=><button className="sideRow" key={w.id} onClick={()=>locate(w.id)}><Mark k={w.key!}/><div><b>{who(w)}</b><small>{w.title||'尚未分配任务'}</small></div><small className={w.pause?'warn':''}>{label(w,a)}</small></button>):<button className="link" onClick={()=>open({kind:'attach',id:'new'})}>添加执行者</button>}
   <div className="line timelineTitle"><h3>产出时间线</h3><button className="link" onClick={()=>open({kind:'log'})}>全部记录</button></div>
   {!outputs.length&&<p className="muted">还没有产出</p>}
   <div className="timeline">{outputs.slice(-4).reverse().map(e=><button key={e.i} onClick={()=>open({kind:'history',index:e.i,id:e.slotId})}><small>{e.time}　{e.actor}</small><span>{e.file}</span></button>)}</div>
  </div>
  <QuotaList/>
 </aside></>
}
function Pane({s,children}:{s:Slot;children:ReactNode}){
 const {a,open,focus,expand,startDrag,setDrag,drop,drag,target}=useHub()
 const main=s.id==='main',k=s.key
 const dragKey=drag.startsWith('key:')
 return <article id={'slot-'+s.id} className={'pane '+(main?'lead':'worker')+(target===s.id?' highlight':'')+(dragKey&&!s.attached?' ready':'')}
 onDragOver={e=>{if(dragKey)e.preventDefault()}} onDrop={e=>drop(e,s.id)}>
  {!s.attached||!k?<div className="empty">
    {!main&&<button className="icon corner" aria-label="移除空窗格" onClick={()=>open({kind:'closeSlot',id:s.id})}><X/></button>}
    {k?<Mark k={k} size={40}/>:<button className="circle" aria-label={main?'选择主平台':'选择执行平台'} onClick={()=>open({kind:'attach',id:s.id})}><Plus/></button>}
    <h3>{k?who(s)+' 已移出':main?'接入主 Agent':'接入执行者'}</h3>
    <p>{k?(s.title||'原会话与项目记录已保留'):'选择平台，或从平台额度列表拖入'}</p>
    <div className="inline">{k&&<button className="btn primary" onClick={()=>open({kind:'attach',id:s.id,key:k})}>重新接入</button>}
    {submitted(s)?<button className="btn" onClick={()=>open({kind:'review',id:s.id})}>查看交付</button>:
    <button className={'btn '+(k?'':'primary')} onClick={()=>open({kind:'attach',id:s.id})}>{k?(main?'更换主平台':s.title?'转交工作单':'换个平台'):'选择平台'}</button>}</div>
  </div>:<>
   <div className="paneHead" draggable onDragStart={e=>startDrag(e,s.id,true)} onDragEnd={()=>setDrag('')}>
    <Mark k={k} size={main?34:29}/><h2>{who(s)}</h2>{main&&<small className="role">主 Agent</small>}
    <button className={'quota '+level(a[k])} title="查看平台额度" onClick={()=>open({kind:'quota',key:k,id:s.id})}>{level(a[k])==='low'&&<TriangleAlert size={14}/>} {balance(k,a[k])}</button>
    <span className="fill"/>
    <button className="icon" aria-label={focus?'退出专注':'放大 '+who(s)} title={focus?'退出专注':'放大窗格'} onClick={()=>expand(focus?'':s.id)}>{focus?<Minimize2/>:<Maximize2/>}</button>
    <button className="eject" aria-label={'移出 '+who(s)} title="移出到桌面" onClick={()=>open({kind:'remove',id:s.id})}><LogOut size={15}/>移出</button>
    <button className="icon" aria-label={who(s)+' 更多操作'} onClick={()=>open({kind:'menu',id:s.id})}><Ellipsis/></button>
   </div>
   {children}
  </>}
 </article>
}
function Status({s}:{s:Slot}){
 const {a}=useHub()
 return <small className={'status '+(s.pause||!s.attached?'paused':s.phase)}>{label(s,a)}</small>
}
function Composer(){
 const {p,a,edit,open}=useHub()
 const input=useRef<HTMLTextAreaElement>(null)
 const k=p.main.key!
 const send=()=>{
   const v=p.draft.trim()
   if(!v)return
   if(!canWork(p.main,a)||level(a[k])!=='ok'){open({kind:'send',text:v});return}
   if(p.goal){open({kind:'note',text:v});return}
   edit('main',p=>startPlan(p,v),'演示计划已生成，可编辑工作单后派发')
 }
 return <div className="composer">
  {!canWork(p.main,a)&&<button className="alert" onClick={()=>open({kind:'quota',id:'main',key:k})}>主 Agent 已暂停，查看额度与续接方式 <ChevronRight size={16}/></button>}
  <div className="compose"><textarea ref={input} rows={2} maxLength={2000} aria-label="给主 Agent 发送消息" placeholder={p.goal?'给主 Agent 发送消息…':'输入项目目标，让主 Agent 拆分任务…'} value={p.draft}
   onChange={e=>edit('main',p=>{p.draft=e.target.value},'',false)}
   onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();send()}}}/>
   <button className="send" disabled={!p.draft.trim()} onClick={send} aria-label="发送"><ArrowUp/></button>
  </div>
 </div>
}
function Lead(){
 const {p,a,open}=useHub()
 const items=p.workers.filter(w=>w.title)
 const feed=useRef<HTMLDivElement>(null)
 useEffect(()=>{if(p.messages.length&&feed.current)feed.current.scrollTop=feed.current.scrollHeight},[p.messages.length,p.id])
 const seed=p.goal.startsWith('优化「小满」')
 return <Pane s={p.main}>
  <div className="thread" ref={feed}>
   {!p.goal?<div className="welcome"><Mark k={p.main.key||'codex'} size={44}/><h2>这次想一起完成什么？</h2><p>写下项目目标，随时可以添加执行者。</p></div>:<>
   <div className="bubble">{p.goal}</div>
   <div className="reply"><Mark k={p.main.key||'codex'} size={26}/><div><b>{who(p.main)}</b>
    <p>{finished(p)?'所有工作单都已通过验收。可以在产出时间线中查看汇总。':!items.length?'目标已记录。请接入执行者，再确认要派发的工作。':seed?'先让用户决定哪些内容值得保存，再设计下次回来时如何继续。两个环节可以并行验证。':'已按执行者生成工作单草稿。打开每一项设置任务内容和验收要求。'}</p>
   </div></div>
   {!!items.length&&<div className="plan"><div className="line"><h3>任务计划</h3><small>{items.filter(w=>w.phase==='done').length} / {items.length} 已通过</small></div>
    {items.map(w=><button key={w.id} className="planRow" onClick={()=>open({kind:submitted(w)?'review':'order',id:w.id})}>
      <Mark k={w.key!}/><div><b>{w.title}</b><small>{who(w)}{w.version>1?' · v'+w.version:''}</small></div><Status s={w}/><ChevronRight size={15}/></button>)}
   </div>}
   {items.some(w=>w.phase==='draft'&&w.attached)&&<button className="btn primary dispatch" onClick={()=>open({kind:'order',id:items.find(w=>w.phase==='draft'&&w.attached)!.id})}>确认工作单 <ArrowRight size={15}/></button>}
   {p.messages.map((m,i)=><div key={i} className={m.actor?'response':'bubble'}>{m.actor&&<b>{m.actor}　</b>}{m.text}</div>)}
   </>}
  </div>
  <Composer/>
 </Pane>
}
function Worker({s}:{s:Slot}){
 const {a,open,edit,p}=useHub()
 const id=s.id,k=s.key!
 if(!s.attached||!k)return <Pane s={s}>{null}</Pane>
 const st=s.phase,review=st==='review'||st==='done',low=level(a[k])==='low',blocked=!canWork(s,a)
 const action=()=>open({kind:'quota',key:k,id})
 const step=()=>edit(id,(p,s,state)=>advance(p,s,state.accounts),st==='sent'?'模拟执行者已接收':s.completed===s.steps.length-1?'已提交给主 Agent 验收':'已更新执行进度')
 return <Pane s={s}><div className="workBody">
  <div className="line"><h3>{s.title||'等待分配任务'}</h3><Status s={s}/></div>
  {review?<button className="file" onClick={()=>open({kind:'review',id})}><FileText/><span>{s.title}{s.version>1?'-v'+s.version:''}.md</span><b>查看交付</b><ChevronRight size={15}/></button>:
  st==='idle'?<p className="muted">在主窗格下达项目目标后，这里会收到工作单。</p>:
  st==='running'?<div className="todo">{s.steps.map((v,i)=><div key={i} className={i<s.completed?'checked':i===s.completed?'now':''}>{i<s.completed?<CheckCircle2/>:<Circle/>}{v}</div>)}</div>:<p className="muted">{s.rule}</p>}
  {s.note&&!review&&<p className="muted">补充要求　{s.note}</p>}
  </div>
  {!review&&<div className="workFoot">
   {(low||s.pause==='quota'||level(a[k])==='empty')&&<button className="warn inline" onClick={action}><TriangleAlert size={14}/>{blocked?level(a[k])==='ok'?'恢复任务':'处理额度':'额度偏低'}<ChevronRight size={13}/></button>}
   <span className="fill"/>
   {s.pause==='manual'?<button className="btn" onClick={()=>open({kind:'pause',id})}>恢复协同</button>:
    !blocked&&st==='running'&&<button className="btn plain" onClick={()=>open({kind:'pause',id})}><Hand size={15}/>接管</button>}
   {!blocked&&st==='draft'&&<button className="btn" onClick={()=>open({kind:'order',id})}>确认派发</button>}
   {!blocked&&(st==='running'||st==='sent')&&<button className="btn" onClick={step}>{st==='sent'?'模拟接收':s.completed===s.steps.length-1?'模拟交付':'推进一步'}</button>}
   {!blocked&&st==='idle'&&p.goal&&<button className="btn" onClick={()=>open({kind:'order',id})}>编辑任务</button>}
  </div>}
 </Pane>
}
function Canvas(){
 const {p,edit,focus,expand,tool,setTool,open,drag,drop,notify}=useHub()
 const area=useRef<HTMLDivElement>(null)
 const pan=useRef<{x:number;y:number;id:number}|null>(null)
 const {x,y,z}=p.view
 const zoom=(n:number)=>edit('main',p=>{const t=Math.round(Math.max(.5,Math.min(1.6,n))*10)/10;p.view={x:x*t/z,y:y*t/z,z:t}},'',false)
 const down=(e:PointerEvent<HTMLDivElement>)=>{
  if(focus||e.pointerType==='touch'||(e.target as Element).closest('button,textarea,input,select,[draggable=true]'))return
  if(!tool&&(e.target as Element).closest('article'))return
  e.currentTarget.setPointerCapture(e.pointerId);pan.current={id:e.pointerId,x:e.clientX-x,y:e.clientY-y}
 }
 const add=()=>{
   edit('new',()=>{},'已添加空窗格')
   requestAnimationFrame(()=>{const lane=document.querySelector('.lane');lane?.scrollTo({top:lane.scrollHeight,behavior:'smooth'})})
 }
 useEffect(()=>{const esc=(e:KeyboardEvent)=>{if(e.key==='Escape'&&!document.querySelector('dialog[open]')){expand('');setTool(false)}};window.addEventListener('keydown',esc);return()=>window.removeEventListener('keydown',esc)},[expand,setTool])
 return <main className={'stage '+(focus?'focused ':'')+(tool?'panning':'')} ref={area} onPointerDown={down}
 onPointerMove={e=>{const start=pan.current;if(start&&start.id===e.pointerId)edit('main',p=>{p.view.x=e.clientX-start.x;p.view.y=e.clientY-start.y},'',false)}}
 onLostPointerCapture={()=>pan.current=null} onPointerUp={()=>pan.current=null}>
  <div className="world" style={{transform:focus?'none':'translate('+x+'px,'+y+'px) scale('+z+')'}}>
   {(!focus||focus==='main')&&<Lead/>}
   {focus!=='main'&&<div className={'lane '+(p.workers.length===2?'pair':'')}>{p.workers.filter(w=>!focus||w.id===focus).map(s=><Worker s={s} key={s.id}/>)}
   {!focus&&<button className={'addWorker '+(drag.startsWith('key:')?'ready':'')} onClick={add} onDragOver={e=>e.preventDefault()} onDrop={e=>drop(e,'new')}><Plus size={20}/>添加执行者</button>}</div>}
  </div>
  {!focus&&<div className="tools">
   <button title="平移画布" aria-label="平移画布" className={'icon '+(tool?'selected':'')} onClick={()=>{setTool(!tool);if(!tool)notify('拖动画布平移，按 Esc 退出')}}><Move/></button>
   <i/><button className="icon" aria-label="缩小" disabled={z<=.5} onClick={()=>zoom(z-.1)}><Minus/></button>
   <button className="percent" title="恢复 100%" onClick={()=>zoom(1)}>{Math.round(z*100)}%</button>
   <button className="icon" aria-label="放大" disabled={z>=1.6} onClick={()=>zoom(z+.1)}><Plus/></button><i/>
   <button className="icon" title="复位画布" aria-label="复位画布" onClick={()=>{edit('main',p=>p.view={x:0,y:0,z:1});setTool(false);area.current?.querySelector('.lane')?.scrollTo(0,0)}}><Scan/></button>
  </div>}
 </main>
}
export function Board(){
 const {setDrag,p}=useHub()
 return <div className="shell" onDragEnd={()=>setDrag('')}><Header/><Sidebar/><Canvas key={p.id}/></div>
}
