import { useState,useEffect,useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { ChevronDown, ChevronRight, CircleCheck, Circle, ArrowUp, Plus, GripVertical, FileText, TriangleAlert, X, CircleDot, Hand, Ellipsis } from 'lucide-react'
import { TaskCanvas } from '../components/TaskCanvas'
import { Modal } from '../components/Modal'
import { TopBar } from '../components/TopBar'
import { PlatformBadge } from '../components/PlatformBadge'
import { WINDOW_DRAG_MIME } from '../dnd'
import { ROLE_SHORT_LABELS } from '../taskMeta'
import type { DesktopTask,DesktopTaskPane } from '../../../shared/desktop'
import { platformType, register, displayName, reserved, balance, level, job, fresh, seed, plan, changeQuota, occupied, summary, blank, log, status, available, submitted, complete, connect, detach, send, advance, review, switchJob } from './model'
import type { Key, State, Job, Slot } from './model'
import '../styles.css'
import '../glass.css'
import './flow.css'

type Screen='platform'|'help'|'reset'|'new'|'switch'|'release'|'remove'|'transfer'|'choose'|'wallet'|'update'|'order'|'review'|'reject'|'history'|'record'|'manual'|'goal'|'menu'|'supplement'|'handoff'
type Panel={kind:Screen;id?:string;k?:Key;i?:number}
const key='agenthub.dsh.flow.preview.v2'
const noop=()=>{}
const stackQuery='(max-width: 960px)'
function useStackedView(){
  const [stacked,set]=useState(()=>window.matchMedia?.(stackQuery).matches??false)
  useEffect(()=>{
    const query=window.matchMedia?.(stackQuery)
    if(!query)return
    const update=()=>set(query.matches)
    query.addEventListener('change',update)
    return ()=>query.removeEventListener('change',update)
  },[])
  return stacked
}
function load(){
  try{const db=JSON.parse(localStorage.getItem(key)||'null');if(db&&job(db))return db as State}catch{}
  return seed()
}
const act='btn btn-primary',secondary='btn',link='flow-link'
function Studio(){
  const [db,save]=useState(load),[modal,open]=useState<Panel|null>(null),[drag,setDrag]=useState<string|null>(null)
  const [text,type]=useState(''),[rule,setRule]=useState(''),[consent,agree]=useState(false),[resetTime,setTime]=useState('')
  const [tab,setTab]=useState(false),[target,aim]=useState(''),[notice,show]=useState(''),[error,fail]=useState('')
  const [pan,move]=useState({x:0,y:0}),[zoom,scale]=useState(1),[saved,durable]=useState(true)
  const p=job(db),a=db.wallet,lead=p.panes[0],workers=p.panes.slice(1),items=workers.filter(s=>s.brief)
  const s=p.panes.find(t=>t.id===modal?.id)??lead,k=modal?.k??s.key??'codex',q=a[k]
  const stacked=useStackedView()
  const [expanded,expand]=useState(false)
  const keys=Object.keys(a) as Key[]
  const windows=keys.map((k,i)=>({platformId:platformType(k),windowId:k,title:displayName(k,a),processName:displayName(k,a),platformName:displayName(k,a),pid:i,isMinimized:false}))
  const root=useRef<HTMLDivElement>(null)
  const state=complete(p)?'已完成':!lead.windowId?'待接入':!available(lead,a)?'暂停调度':!p.goal?'待规划':items.some(i=>i.phase==='review')?'待验收':!items.length?'待分工':items.every(t=>t.phase==='draft')?'待派发':items.some(t=>!submitted(t)&&(!t.windowId||t.pause))?'待处理':'执行中'
  const task:DesktopTask={id:p.id,title:p.title,note:p.goal,panes:p.panes,status:'doing',workOrders:[],events:[],createdAt:'',updatedAt:'',budget:{tokens:null,cost:null,currency:null}}
  function reset(){
    move({x:0,y:0});scale(1)
    if(stacked)root.current?.querySelector('.canvas-viewport')?.scrollTo?.(0,0)
  }
  function pick(id=''){
    aim(id);setTab(true);expand(false)
    requestAnimationFrame(()=>root.current?.querySelector('.side-scroll')?.scrollTo?.(0,0))
  }
  function collapse(){aim('');setTab(false);expand(false)}
  function close(){open(null);fail('')}
  function dialog(kind:Screen,t?:Slot,account?:Key,i?:number){
    type(kind==='order'?t!.brief:kind==='goal'||kind==='supplement'?p.draft:kind==='update'?String(a[account!].left??''):'')
    setRule(kind==='order'?t!.accept:kind==='update'?String(a[account!].week??''):'')
    setTime(account?a[account].reset:'');agree(false);fail('');open({kind,id:t?.id,k:account,i})
  }
  useEffect(()=>{try{localStorage.setItem(key,JSON.stringify(db));durable(true)}catch{durable(false)}},[db])
  useEffect(()=>{if(!notice)return;const timer=setTimeout(()=>show(''),2600);return()=>clearTimeout(timer)},[notice])
  useEffect(()=>{reset();collapse()},[p.id,stacked])
  useEffect(()=>{if(root.current)root.current.inert=!!modal
    if(modal)document.querySelector<HTMLElement>('.modal-card input:not([type=checkbox]), .modal-card textarea, .modal-head button')?.focus()
  },[modal])
  function edit(id:string,fn:(p:Job,t:Slot,data:State)=>void,msg='',keep=false){
    const data=structuredClone(db),proj=job(data),slot=proj.panes.find(t=>t.id===id)
    if(!slot)return
    try{fn(proj,slot,data);save(data);if(!keep)close();if(msg)show(msg)}
    catch(e){const message=(e as Error).message;if(modal)fail(message);else show(message)}
  }
  function locate(id:string){
    const pane=document.getElementById('head-'+id)?.parentElement,view=pane?.closest('.canvas-viewport')
    if(!pane||!view)return
    if(stacked){
      collapse()
      requestAnimationFrame(()=>pane.scrollIntoView?.({block:'nearest'}))
      return
    }
    const box=pane.getBoundingClientRect(),area=view.getBoundingClientRect()
    const axis=(v:number,start:number,end:number,lo:number,hi:number)=>start<lo||end>hi?v+lo-start:v
    move({x:axis(pan.x,box.left,box.right,area.left+10,area.right-10),y:axis(pan.y,box.top,box.bottom,area.top+10,area.bottom-48)})
  }
  function request(t:Slot){
    if(t.key){dialog('choose',t);return}
    pick(t.id)
  }
  function attach(id:string,account:string,confirm=false){
    if(!keys.includes(account as Key))return
    const u=account as Key,t=p.panes.find(v=>v.id===id)
    if(occupied(p,u)){show('窗口已占用，请先移出应用');return}
    const prev=reserved(p,u)
    if(prev&&prev.id!==id){
      dialog('choose',prev)
      return
    }
    if(t?.key&&t.key!==u&&!confirm){dialog('transfer',t,u);return}
    if(id!=='new'&&!t)return
    const dest=t??blank()
    edit(t?.id??lead.id,(proj,slot,data)=>{
      if(!t){slot=dest;proj.panes.push(slot)}
      connect(proj,slot,u,data.wallet)
    },displayName(u,a)+' 已接入')
    collapse();requestAnimationFrame(()=>locate(dest.id))
  }
  function add(){
    const free=workers.find(t=>!t.key)
    const slot=free??blank()
    if(!free)edit(lead.id,p=>p.panes.push(slot))
    pick(slot.id)
    if(!stacked)requestAnimationFrame(()=>locate(slot.id))
  }
  const inspect=(t:Slot)=>dialog(submitted(t)?'review':'order',t)
  function wallet(account:Key){dialog('wallet',p.panes.find(t=>t.windowId===account),account)}
  function recordRow(i:number){
    const e=p.log[i]
    return <button className="flow-entry" key={i} onClick={()=>dialog('record',p.panes.find(t=>t.id===e.slot),undefined,i)}>
      <time>{e.time}</time><span>{e.actor}</span><b>{e.title}</b></button>
  }
  function stage(t:Slot){
    return <span className={'flow-status '+(t.pause?'warn':t.phase)}>{!t.windowId&&submitted(t)?(t.phase==='review'?'待验收 · 已移出':'已通过 · 已移出'):status(t)}</span>
  }
  function sidebar(){
    return <aside className={'side-panel'+(tab||expanded?' flow-open':'')}>
      <div className="task-head">
        <button className="task-switch-btn" onClick={()=>dialog('switch')}><div className="task-switch-copy"><span className="eyebrow">当前任务</span><strong className="task-switch-title">{p.title}</strong></div><ChevronDown size={16}/></button>
        <div className="task-status-row">
          <button className="flow-link flow-fold" aria-expanded={tab||expanded} onClick={()=>tab||expanded?collapse():expand(true)}>{tab||expanded?'收起':'任务进展'}</button><span className="flow-state">{state}</span><button className={link} onClick={()=>dialog('handoff',lead)}>交接摘要</button></div>
      </div>
      <div className="side-tabs">
        <button className={'side-tab '+(!tab?'is-active':'')} onClick={()=>{setTab(false);aim('');expand(true)}}>进展</button>
        <button className={'side-tab '+(tab?'is-active':'')} onClick={()=>pick()}>平台窗口</button>
      </div>
      <div className="side-scroll">
      {tab?<section className="flow-section">
        <h3>{target?(target===lead.id?'选择主平台':'选择执行者'):'选择平台窗口'}<button className={link} onClick={()=>dialog('platform')}><Plus size={14}/>添加平台</button></h3>
        <p className="minor">{stacked?'点击选择。':'点击接入，或拖入空窗格。'}每项任务使用独立的演示窗口，余额共享。</p>
        {keys.map(u=><button className="flow-source" aria-label={'接入 '+displayName(u,a)+' · '+balance(u,a[u])} key={u} disabled={occupied(p,u)} draggable={!occupied(p,u)}
          onDragStart={e=>{e.dataTransfer.setData(WINDOW_DRAG_MIME,u);setDrag(u)}} onDragEnd={()=>setDrag(null)}
          onClick={()=>attach(reserved(p,u)?.id||target||p.panes.find(v=>!v.key)?.id||'new',u)}>
          <GripVertical size={15}/><PlatformBadge platformId={platformType(u)} platformName={displayName(u,a)}/><span>{occupied(p,u)?'已接入':reserved(p,u)?'接回原位':balance(u,a[u])}</span></button>)}
        {target&&<button className={link} onClick={collapse}>取消接入</button>}
      </section>:<>
        <section className="flow-section">
          <h3>主 Agent</h3>
          <button className="flow-agent" onClick={()=>lead.windowId?locate(lead.id):request(lead)}>
            <span>{lead.platformName||'选择主平台'}</span>{stage(lead)}</button>
          <div className="flow-steps">{['制定计划','派发任务','验收交付'].map((v,i)=><div key={v}>
            {[!!p.goal,complete(p)||items.length>0&&!items.some(t=>t.phase==='draft'),complete(p)][i]?<CircleCheck size={14}/>:<Circle size={14}/>} {v}</div>)}</div>
        </section>
        <section className="flow-section"><h3>执行者<button className={link} onClick={add}><Plus size={15}/>添加</button></h3>
          {workers.map(t=><button className="flow-agent" key={t.id} onClick={()=>t.windowId?locate(t.id):request(t)}>
            <div>{t.platformName||'接入窗口'}<small>{t.brief}</small></div>{stage(t)}</button>)}
          {!workers.length&&<p className="minor">添加执行者后可派发工作单。</p>}
        </section>
        <section className="flow-section"><h3>时间线<button className={link} onClick={()=>dialog('history')}>全部记录</button></h3>
          {p.log.slice(0,4).map((_,i)=>recordRow(i))}
          {!p.log.length&&<p className="minor">任务的进展和产出会显示在这里。</p>}
        </section>
      </>}
      </div>
      <section className="wallet-list"><h3>平台额度 <button className="minor" onClick={()=>dialog('help')}>{saved?'演示数据':'仅本次有效'}</button></h3>
        {keys.map(u=><button className={'wallet-row '+level(a[u])} key={u} onClick={()=>wallet(u)} title="查看剩余额度与恢复方式">
          <span>{displayName(u,a)}</span>{['low','zero'].includes(level(a[u]))&&<TriangleAlert size={14}/>}
          <b>{balance(u,a[u])}{u==='workbuddy'&&a[u].left!==null&&' · '+Number((100*a[u].left!/a[u].total).toFixed(1))+'%'}</b><ChevronRight size={13}/></button>)}
      </section>
    </aside>
  }
  function head(pane:DesktopTaskPane){
    const t=pane as Slot,u=t.key
    return <header className="pane-head" id={'head-'+t.id}>
      <div className="pane-head-main">
        <span className={'role-chip role-chip--'+t.role}>{ROLE_SHORT_LABELS[t.role]}</span>
        <span className="pane-title">{t.platformName||(t===lead?'主 Agent':'执行者')}</span>
      </div>
      <div className="pane-head-actions">
        {u&&t.windowId&&<button className={'flow-balance '+level(a[u])} onClick={()=>wallet(u)} title="查看额度">{balance(u,a[u])}</button>}
        {t.windowId?<><button className="pane-action" title={"移出 "+t.platformName} onClick={()=>dialog('release',t)}>移出</button>
          <button className="icon-btn icon-btn--small" aria-label={t.platformName+' 更多操作'} onClick={()=>dialog('menu',t)}><Ellipsis size={16}/></button></>:
          <>{!u&&<button className="pane-action" onClick={()=>request(t)}>接入</button>}
          {t.role==='worker'&&<button className="icon-btn icon-btn--small" aria-label="移除空窗格" onClick={()=>dialog('remove',t)}><X size={15}/></button>}</>}
      </div>
    </header>
  }
  function issue(){
    if(!p.draft.trim())return
    if(!available(lead,a)){wallet(lead.key!);return}
    dialog(p.goal?'supplement':'goal',lead)
  }
  function content(pane:DesktopTaskPane){
    const t=pane as Slot,u=t.key!,credit=level(a[u])
    if(!t.windowId)return <div className="flow-away">
      <h3>{t.platformName} 已移出</h3><p>{t.brief?t.brief+' · '+t.step+'/'+t.steps.length+' 步已完成':'原会话与任务进度已保留'}</p>
      <div className="flow-line"><button className={act} onClick={()=>request(t)}>重新接入</button>
      {submitted(t)?<button className={secondary} onClick={()=>inspect(t)}>查看交付</button>:
      <button className={secondary} onClick={()=>dialog('choose',t)}>{t===lead?'更换主平台':'转交工作单'}</button>}</div></div>
    if(t===lead)return <div className="flow-thread">
      <div className="flow-feed">
        {p.goal?<><div className="flow-bubble">{p.goal}</div>
          <div className="flow-response"><b>{t.platformName}</b><p>{complete(p)?'已通过全部验收。可在时间线查看验收汇总。':!items.length?'已记录目标，添加执行者后即可分工。':p.goal.startsWith('优化「小满」')?'把保存对话和恢复会话分开处理，两个执行者可以并行推进。':'已按执行者准备工作单草稿。请核对任务内容和验收要求。'}</p></div>
          {items.length>0&&<div className="flow-plan"><h3>任务计划 <small>{items.filter(x=>x.phase==='done').length} / {items.length} 已通过</small></h3>
          {items.map(v=><button key={v.id} onClick={()=>inspect(v)}><div>{v.brief}<small>{v.platformName} · v{v.version}</small></div>{stage(v)}<ChevronRight size={15}/></button>)}</div>}
          {p.log.filter(e=>e.title==='补充要求').slice(0,2).reverse().map((e,i)=><div className="flow-bubble" key={i}>{e.detail}</div>)}
        </>:<div className="flow-welcome"><h2>这次想一起完成什么？</h2><p>输入目标，选择执行者，再确认工作单。</p></div>}
      </div>
      {!available(t,a)&&<button className="flow-alert" onClick={()=>wallet(u)}>主 Agent 暂停调度，查看额度与交接方式 <ChevronRight size={14}/></button>}
      <div className="flow-compose"><textarea aria-label="任务目标" rows={2} maxLength={1600} value={p.draft}
        placeholder={p.goal?'补充任务要求…':'输入任务目标…'} onChange={e=>edit(t.id,p=>{p.draft=e.target.value})}
        onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();issue()}}}/>
        <button disabled={!p.draft.trim()} aria-label="发送目标" onClick={issue}><ArrowUp size={19}/></button></div>
    </div>
    const blocked=!available(t,a)
    return <div className="flow-exec">
      <h3><span>{t.brief||'等待工作单'}</span>{stage(t)}</h3>
      <div className="flow-progress">
        {submitted(t)?<button className="flow-file" onClick={()=>inspect(t)}><FileText size={18}/>{t.brief} · v{t.version}<ChevronRight size={15}/></button>:
        t.phase==='running'?t.steps.map((v,i)=><div className={i<t.step?'passed':i===t.step?'current':''} key={i}>
        {i<t.step?<CircleCheck size={16}/>:i===t.step?<CircleDot size={16}/>:<Circle size={16}/>}{v}</div>):
        <p className="minor">{t.accept||'在主窗格输入目标，再确认要派发的工作。'}</p>}
        {t.feedback&&!submitted(t)&&<p className="minor">修改意见　{t.feedback}</p>}
      </div>
      <div className="flow-footer">
        {!submitted(t)&&(credit!=='ok'||t.pause==='quota')&&<button className="flow-attention" onClick={()=>wallet(u)}>
          <TriangleAlert size={14}/>{t.pause==='quota'?(credit==='ok'?'继续任务':'处理额度'):credit==='unknown'?'额度未知':'额度偏低'}<ChevronRight size={13}/></button>}
        <i/>
        {submitted(t)?<button className={link} onClick={()=>inspect(t)}>{t.phase==='done'?'查看交付':'查看并验收'}<ChevronRight size={15}/></button>:<>
          {t.phase==='running'&&t.pause!=='quota'&&<button className={link} onClick={()=>dialog('manual',t)}><Hand size={14}/>{t.pause==='manual'?'恢复协同':'接管'}</button>}
          {!blocked&&t.phase==='draft'&&<button className={act+' btn-sm'} onClick={()=>inspect(t)}>确认派发</button>}
          {!blocked&&['sent','running'].includes(t.phase)&&<button className="btn btn-sm" onClick={()=>edit(t.id,(p,t,d)=>advance(p,t,d.wallet))}>{t.phase==='sent'?'模拟接收':t.step===t.steps.length-1?'模拟交付':'推进一步'}</button>}
        </>}
      </div></div>
  }
  function panel(){
    if(!modal)return null
    const kind=modal.kind,original=s.key,limit=level(q),occupiedHere=k===s.windowId,leadSlot=s===lead
    const go=(title:string,fn:()=>void,disabled=false,primary=true)=><button className={primary?act:secondary} disabled={disabled} onClick={fn}>{title}</button>
    const row=(title:string,fn:()=>void,disabled=false)=><button className="flow-option" disabled={disabled} onClick={fn}>{title}<ChevronRight size={16}/></button>
    const box=(title:string,body:React.ReactNode,actions?:React.ReactNode)=><Modal title={title} onClose={close}
      footer={actions?<>{go('取消',close,false,false)}{actions}</>:null}>
        <div className="flow-dialog">{body}{error&&<p role="alert">{error}</p>}</div></Modal>
    const field=(title:string,lines=3)=><label>{title}<textarea maxLength={1600} rows={lines} value={text} onChange={e=>type(e.target.value)}/></label>
    const risk=(u:Key)=><p className="risk" key={u}>{displayName(u,a)} 剩余 {balance(u,a[u])}。{({zero:'额度已耗尽，暂停新请求。',low:'额度偏低，请留意剩余步骤。',unknown:'可用额度未核实。',ok:'额度正常。'})[level(a[u])]}</p>
    const attachChoice=()=>dialog('choose',s)
    const resolve=(t:Slot)=>!t.windowId?request(t):t.pause==='manual'?dialog('manual',t):wallet(t.key!)
    const choices=keys.filter(u=>!occupied(p,u)&&(!reserved(p,u)||reserved(p,u)?.id===s.id)&&(!submitted(s)||s.key===u))
    const blocker=!available(lead,a)?lead:!available(s,a)?s:null
    switch(kind){
      case 'platform':{
        const duplicate=keys.some(u=>displayName(u,a).toLowerCase()===text.trim().toLowerCase())
        return box('添加平台',<>
          <label>平台名称<input maxLength={30} placeholder="输入桌面应用名称" value={text} onChange={e=>type(e.target.value)}/></label>
          {duplicate&&<p role="alert">该名称已存在，请在平台列表中选择。</p>}
          <p>仅添加本地演示窗口，初始额度未知。添加后可选为主 Agent 或执行者，不会启动或连接真实应用。</p>
        </>,go('添加到列表',()=>{
          edit(lead.id,(_,__,data)=>{register(data.wallet,text)},'已添加，请选择接入位置')
          if(modal.id)dialog('choose',s)
          else requestAnimationFrame(()=>{const el=root.current?.querySelector('.side-scroll');if(el)el.scrollTop=el.scrollHeight})
        },!text.trim()||duplicate))
      }
      case 'help':return box('交互演示',<><p>这是本地样例，窗口、回执和额度均为模拟。{stacked?'窄窗口按顺序显示各个窗格，向下滚动查看执行者。放宽窗口后可拖动、缩放和调节尺寸。':'可拖动窗格边缘，双击右下角恢复自动尺寸。拖动标题栏平移画布。'}点「移出」归还应用。</p>
        <p>工作单的「模拟接收」「推进一步」「模拟交付」用于代演平台操作。点击额度可以测试等待、恢复和转交。</p>
        {row('重置演示数据',()=>dialog('reset'))}</>)
      case 'reset':return box('重置演示？',<p>这会清除当前原型中的所有演示任务和手动余额，恢复「片刻」样例。</p>,go('确认重置',()=>{save(seed());close()}))
      case 'switch':return box('切换任务',<>{db.jobs.map(t=><div key={t.id}>{row(t.title+(p.id===t.id?' · 当前':''),()=>edit(lead.id,(_,__,d)=>switchJob(d,t.id)))}</div>)}{row('新建任务',()=>dialog('new'))}</>)
      case 'new':{
        const dup=db.jobs.some(j=>j.title===text.trim())
        return box('新建任务',<><label>任务名称<input maxLength={40} value={text} onChange={e=>type(e.target.value)}/></label>{dup&&<p>名称已存在</p>}<p>新任务从空白主窗格开始。平台余额在所有演示任务间共享。</p></>,
        go('创建任务',()=>edit(lead.id,(_,__,d)=>{const proj=fresh(text.trim());d.jobs.unshift(proj);switchJob(d,proj.id)}),!text.trim()||dup))
      }
      case 'history':return box('任务记录',<>{p.log.length?p.log.map((_,i)=>recordRow(i)):<p>暂无记录</p>}</>)
      case 'record':{
        const e=p.log[modal.i!]
        return box(e.title,<><small>{e.time} · {e.actor} · v{e.version}</small><pre>{e.detail}</pre>
          {s.id===e.slot&&s.phase==='review'&&s.version===e.version&&e.detail===s.result&&row('查看并验收',()=>inspect(s))}
          {row('返回全部记录',()=>dialog('history'))}</>)
      }
      case 'menu':return box(s.platformName+' · 窗格操作',<>
        {s.brief&&row(submitted(s)?'查看交付':'查看工作单',()=>inspect(s))}
        {!submitted(s)&&row(leadSlot?'更换主 Agent':'转交工作单',attachChoice)}
        {row('查看额度和恢复方式',()=>wallet(k))}
        {row('复制交接摘要',()=>dialog('handoff',s))}
        {row('恢复自动尺寸',()=>edit(s.id,(_,t)=>{t.width=null;t.height=null;reset()}))}
        {row('移出到桌面',()=>dialog('release',s))}</>)
      case 'handoff':return box('交接摘要',<><pre>{summary(p,s)}</pre>
        <p>只复制以上内容。复制后仍需核实新会话是否接收。</p></>,go('复制摘要',async()=>{try{await navigator.clipboard.writeText(summary(p,s));show('已复制交接摘要');close()}catch{fail('无法访问剪贴板，请选中以上文字手动复制。')}}))
      case 'release':return box('将 '+s.platformName+' 移出到桌面？',<>
        <p>原应用保持打开。保留原位置、窗格大小、会话和已完成步骤。</p>
        <p>{leadSlot?'暂停新的派发与验收。已接单的执行者可以继续并提交成果。':submitted(s)?'已提交的内容可以继续验收。':s.brief?'暂停「'+s.brief+'」，重新接入后从断点继续。':'移出后可随时重新接入。'}</p>
        <small>当前为窗口归还演示，不控制真实应用。</small>
        {!submitted(s)&&row(leadSlot?'先更换主平台':'先转交剩余步骤',attachChoice)}</>,go('移出到桌面',()=>edit(s.id,detach,'已模拟移出，原窗格保留')))
      case 'remove':return box('移除空窗格？',s.brief&&s.phase!=='done'?<><p>工作单还未完成，请先处理。</p>{row(s.phase==='review'?'查看交付':'重新接入或转交',()=>s.phase==='review'?inspect(s):attachChoice())}</>:<p>只移除空窗格，已验收的交付和历史记录保留在时间线中。</p>,
        s.brief&&s.phase!=='done'?null:go('移除窗格',()=>edit(s.id,p=>{p.panes=p.panes.filter(t=>t.id!==s.id)})))
      case 'choose':return box(leadSlot?'选择主平台':'重新接入或转交',<>
        <p>同一窗口只能使用一次。重新接入原会话保留进度，换平台时先预览交接。</p>
        {keys.map(u=><div key={u}>{row(displayName(u,a)+'　'+(occupied(p,u)?'已占用':reserved(p,u)&&s.key!==u?'原窗格保留中':balance(u,a[u]))+(u===s.key&&!s.windowId?' · 原窗口':''),()=>attach(s.id,u),!choices.includes(u)||u!==s.key&&level(a[u])==='zero')}</div>)}
        {choices.every(u=>level(a[u])==='zero')&&<p>暂无可用窗口，可先移出闲置应用、更新余额或等待恢复。</p>}
        {!submitted(s)&&row('添加其他平台',()=>dialog('platform',s))}
        {row('查看交接摘要',()=>dialog('handoff',s))}</>)
      case 'transfer':return box(leadSlot?'更换主 Agent':'确认转交',<>
        <h3>{s.platformName} → {displayName(k,a)}</h3><p>{leadSlot?'原主窗口归还桌面。新主 Agent 负责后续派发与验收，执行中的工作单保持原状。':'确认交接后，原窗口归还桌面，保留完成项，只为剩余步骤生成草稿。需另行确认派发。'}</p>
        <pre>{summary(p,s)}</pre>
        <small>演示中已模拟核实原平台的在途操作。真实执行未确认停止前不能转交。</small>{limit!=='ok'&&risk(k)}
        </>,go('确认交接',()=>attach(s.id,k,true),limit==='zero'||submitted(s)))
      case 'wallet':{
        function change(mode:'empty'|'reset'){
          edit(lead.id,(_,__,db)=>changeQuota(db,k,{...q,left:mode==='empty'?0:q.total,week:k==='codex'&&mode==='reset'?100:q.week,source:mode==='empty'?'模拟耗尽':'模拟恢复'},mode==='reset'),'',true)
        }
        return box(displayName(k,a)+' · 平台额度',<>
          <h3>{balance(k,q)} <button className={link} onClick={()=>dialog('update',s,k)}>手动更新</button></h3>
          {q.left!==null&&<><progress aria-label="剩余额度" value={q.left} max={q.total}/>{k==='workbuddy'&&<small>总额 {q.total.toLocaleString('zh-CN')} 积分 · 剩余 {Number((100*q.left/q.total).toFixed(2))}%</small>}</>}
          {q.week!==undefined&&<progress aria-label="周额度" value={q.week} max={100}/>}
          <small>{q.source}　预计重置　{q.reset||'未知'}</small>
          {limit!=='ok'&&risk(k)}
          {q.week===0&&<p>周额度已用尽，短周期恢复后仍需等待周额度。</p>}
          {occupiedHere&&!submitted(s)&&<>
            {s.pause==='manual'?<p>人工接管中，额度恢复后仍需手动恢复协同。</p>:
            s.pause==='quota'?<>
              {row('从断点继续',()=>edit(s.id,(p,t)=>{t.pause='';t.auto=false;log(p,t,'从断点继续')}),limit==='zero'||limit==='unknown')}
              {s.phase==='running'&&<label className="flow-check"><input type="checkbox" checked={s.auto} onChange={e=>edit(s.id,(_,t)=>{t.auto=e.target.checked},'',true)}/>核实恢复且剩余超过 15% 时自动继续本单</label>}</>:
            row('保存进度，等待恢复',()=>edit(s.id,(p,t)=>{t.pause='quota';log(p,t,'等待额度恢复')},'已保存进度，点击余额可继续'))}
            {row(leadSlot?'更换主 Agent 并交接':'转交未完成的步骤',attachChoice)}
          </>}
          {q.name&&!db.jobs.some(j=>j.panes.some(t=>t.key===k))&&row('从演示列表移除',()=>edit(lead.id,(_,__,data)=>{delete data.wallet[k]},'已移除未绑定的演示平台'))}
          <small>预警线暂设 15%。在原平台补充额度后可手动更新。手填余额或到达预计时间均不会自动续跑。</small>
        </>,<>{go(limit==='zero'?'模拟恢复':'模拟耗尽',()=>change(limit==='zero'?'reset':'empty'),false,false)}{go(occupiedHere&&!s.pause&&limit==='low'?'继续当前任务':'完成',close)}</>)
      }
      case 'update':{
        const valid=(x:string,n:number)=>x.trim()!==''&&Number.isFinite(Number(x))&&Number(x)>=0&&Number(x)<=n
        const invalid=!consent&&(!valid(text,q.total)||k==='codex'&&!valid(rule,100))
        return box('更新 '+displayName(k,a)+' 额度',<>
          <label className="flow-check"><input type="checkbox" checked={consent} onChange={e=>agree(e.target.checked)}/>暂时无法核实</label>
          {!consent&&<><label>{k==='workbuddy'?'剩余积分，最多 2,000':k==='codex'?'5 小时窗口剩余百分比':'剩余百分比'}<input type="number" value={text} onChange={e=>type(e.target.value)}/></label>
          {k==='codex'&&<label>本周剩余百分比<input type="number" value={rule} onChange={e=>setRule(e.target.value)}/></label>}</>}
          <label>重置时间，未知可留空<input value={resetTime} maxLength={45} onChange={e=>setTime(e.target.value)}/></label>
          <small>{invalid?'请检查数值是否在有效范围内。':'保存会更新当前浏览器内全部演示任务的余额。'}</small></>,go('保存额度',()=>{
            edit(lead.id,(_,__,data)=>changeQuota(data,k,{...q,left:consent?null:Number(text),week:!consent&&k==='codex'?Number(rule):undefined,reset:resetTime,source:'手动录入 · '+new Date().toTimeString().slice(0,5)}))
            dialog('wallet',s,k)
          },invalid))
      }
      case 'manual':{
        const back=s.pause==='manual'
        return box(back?'恢复协同':'人工接管',<><p>{back?'不修改要求时继续原进度。新增要求会产生新版草稿，需要重新确认。':'仅暂停当前工作单，其他执行者正常推进。'}</p>
          {back&&field('补充要求，可留空')}
          {back&&limit==='zero'&&row('额度耗尽，查看恢复方式',()=>wallet(k))}</>,go(back?'恢复协同':'确认接管',()=>edit(s.id,(p,t)=>{
            t.auto=false;t.pause=back?'':'manual'
            if(back&&text.trim()){t.version++;t.feedback=text.trim();t.phase='draft'}
            log(p,t,back?'恢复协同':'人工接管')
          }),back&&limit==='zero'))
      }
      case 'goal':case 'supplement':return box(kind==='goal'?'确认任务目标':'补充任务要求',<>
        {field('发送给 '+lead.platformName)}{limit!=='ok'&&risk(k)}
        <small>{kind==='goal'?'基于执行者生成演示工作单，派发前可编辑。':'补充说明记入主对话，单项调整请在执行者窗格接管后修改。'}</small>
        </>,go(limit==='ok'?'确认发送':'了解风险并继续',()=>edit(lead.id,(p,t)=>{
          if(!p.goal){p.goal=text.trim();p.panes.forEach(w=>plan(p,w));log(p,t,'制定任务计划')}
          else log(p,t,'补充要求',text.trim())
          p.draft=''
        }),!text.trim()))
      case 'order':{
        const risks=keys.filter(u=>(u===lead.key||u===s.key)&&level(a[u])!=='ok')
        const store=(_:Job,t:Slot)=>{t.brief=text.trim()||t.brief;t.accept=rule.trim()||t.accept;if(!t.step)t.steps[1]='完成'+t.brief}
        return box('工作单 · v'+s.version,<>
          <b>{s.platformName}　{status(s)}</b>
          {s.phase==='draft'?<>
            {field('工作内容',2)}<label>验收要求<textarea value={rule} rows={3} onChange={e=>setRule(e.target.value)}/></label>
            {s.feedback&&<p>需修改　{s.feedback}</p>}
            {risks.map(risk)}
            {blocker?row(blocker.platformName+' 未就绪，前往处理',()=>{edit(s.id,store);resolve(blocker)}):
             !!risks.length&&<label className="flow-check"><input type="checkbox" checked={consent} onChange={e=>agree(e.target.checked)}/>已了解额度风险，仍要派发这张工作单</label>}
            {row('转交其他平台',()=>{edit(s.id,store);attachChoice()})}
          </>:<><pre>{summary(p,s)}</pre>{row('查看交接摘要',()=>dialog('handoff',s))}{!s.windowId&&row('重新接入或转交',attachChoice)}</>}
        </>,s.phase==='draft'?go('确认派发',()=>edit(s.id,(p,t,data)=>{store(p,t);send(p,t,data.wallet,consent)},'等待执行者模拟接收'),!!blocker||!text.trim()||!rule.trim()||!!risks.length&&!consent):null)
      }
      case 'review':case 'reject':{
        const reject=kind==='reject'
        return box(s.brief+' · v'+s.version,<><small>验收要求　{s.accept}</small><pre>{s.result}</pre>
          {reject&&field('退回原因')}{!available(lead,a)&&s.phase==='review'&&row('先恢复主 Agent 再验收',()=>resolve(lead))}
        </>,s.phase==='review'&&available(lead,a)?<>
          {!reject&&go('退回修改',()=>dialog('reject',s),false,false)}
          {go(reject?'确认退回':'验收通过',()=>edit(s.id,(p,t,d)=>review(p,t,d.wallet,reject?text:undefined),reject?'已生成新版草稿':'已通过验收'),reject&&!text.trim())}
        </>:null)
      }
    }
  }
  return <>
    <div className="app flow-preview" ref={root}>
      <TopBar activeTask={task} platformTabOpen={tab} onShowPlatforms={()=>tab?collapse():pick()} onOpenProjectSettings={()=>dialog('new')}/>
      <button className="flow-demo" onClick={()=>dialog('help')}>交互演示</button>
      <div className="app-body">
        {sidebar()}
        <TaskCanvas key={p.id} bridge={null} task={task} windows={windows} panesHidden={false} pendingTarget={target?{paneId:target,label:'接入平台'}:null}
          draggingWindowId={drag} pan={pan} zoom={zoom} onPanChange={move} onZoomStep={d=>scale(z=>Math.max(.65,Math.min(1.5,z+d)))}
          mirroredPaneIds={new Set()} mirrorFrames={{}} mirrorCursors={{}} mirrorEligiblePaneIds={new Set()} nativeViewPaneIds={new Set()}
          onShowNativePane={noop} onShowMirrorPane={noop} onMirrorInput={noop} onMirrorResize={noop} onRequestDetach={noop} onReportError={show}
          onResizePane={(id,w,h)=>edit(id,(_,t)=>{t.width=w;t.height=h})} onOpenTarget={t=>request(t as Slot)} onAttachWindow={attach}
          onAttachNewWorker={u=>attach('new',u)} onAddWorker={add} onRemovePane={noop} onTakeOver={noop} onResume={noop}
          preview={{header:head,content,stacked,active:t=>!!(t as Slot).key}}/>
      </div>
    </div>
    {panel()}
    {notice&&!modal&&<div className="flow-toast" role="status">{notice}</div>}
  </>
}
createRoot(document.getElementById('root')!).render(<Studio/>)
