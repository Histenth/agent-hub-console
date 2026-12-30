import { createContext,useContext,useState,useEffect,useRef } from 'react'
import type { ReactNode,DragEvent } from 'react'
import { Bot, Terminal, Waves, MessageCircle, X } from 'lucide-react'
import { all, blank, balance, canWork, connect, finished, keys, level, names, occupied, propose, seed, submitted, who } from './model'
import type { Key, Project, Slot, Workspace } from './model'

export type Popup = { kind:'new'|'switch'|'library'|'attach'|'confirm'|'remove'|'quota'|'editQuota'|'order'|'review'|'history'|'pause'|'info'|'reset'|'note'|'project'|'log'|'menu'|'closeSlot'|'handoff'|'send'; id?:string; key?:Key; index?:number; text?:string }
export type Edit = (p:Project,s:Slot,state:Workspace)=>void
const storage='agenthub.preview.20261228.1'
function load() {
  try {
    const d=JSON.parse(localStorage.getItem(storage)||'null') as Workspace
    if(d?.projects.some(p=>p.id===d.active))return d
  } catch { /* storage can be unavailable for file: URLs */ }
  return seed()
}
function useWorkspace(){
  const [state,set]=useState(load)
  const [memory,setMemory]=useState(false)
  const [popup,open]=useState<Popup|null>(null)
  const [toast,show]=useState('')
  const [focus,expand]=useState('')
  const [rail,setRail]=useState(false)
  const [drag,setDrag]=useState('')
  const [tool,setTool]=useState(false)
  const [target,aim]=useState('')
  const timer=useRef(0)
  const p=state.projects.find(p=>p.id===state.active)!
  const a=state.accounts
  const s=all(p).find(s=>s.id===popup?.id)??p.main
  function notify(text:string){window.clearTimeout(timer.current);show(text);timer.current=window.setTimeout(()=>show(''),3000)}
  useEffect(()=>{try{localStorage.setItem(storage,JSON.stringify(state));setMemory(false)}catch{setMemory(true)}},[state])
  function edit(id:string,fn:Edit,message='',close=true){
    const next=structuredClone(state)
    const project=next.projects.find(x=>x.id===next.active)!
    const item=id==='new'?blank():all(project).find(s=>s.id===id)
    if(!item){notify('窗格已变更，请重新选择');return}
    if(id==='new')project.workers.push(item)
    try{fn(project,item,next)}catch(e){notify((e as Error).message);return}
    if(next.active!==state.active){expand('');setRail(false);aim('');setTool(false)}
    set(next);if(close)open(null);if(message)notify(message)
  }
  function pick(id:string,k:Key,confirmed=false){
    const current=all(p).find(x=>x.id===id)
    if(occupied(p,k)){notify('该窗口已在画布中');return}
    if(current?.key&&current.key!==k&&submitted(current)){notify('交付已留档，可查看交付或重新接入原窗口');return}
    if(!confirmed&&current?.key&&current.key!==k){open({kind:'confirm',id,key:k});return}
    edit(id,(project,item)=>{
      connect(project,item,k,a)
      if(project.goal&&id!=='main'&&item.phase==='idle')propose(project,item,project.workers.indexOf(item))
    },names[k]+' 已接入'+(id==='main'?'主窗格':'执行者窗格'))
    if(id==='new')expand('')
    setRail(false)
  }
  function drop(e:DragEvent,id:string){
    e.preventDefault();e.stopPropagation()
    const k=e.dataTransfer.getData('application/x-ah-platform') as Key
    if(keys.includes(k)){
      const t=all(p).find(x=>x.id===id)
      if(t?.attached&&t.key===k)notify('已经是当前窗口')
      else if(t?.key&&t.key!==k)pick(id,k)
      else if(level(a[k])!=='ok'||t?.key)open({kind:'attach',id,key:k})
      else pick(id,k)
    }
    setDrag('')
  }
  function startDrag(e:DragEvent,id:string,pane=false){
    e.dataTransfer.effectAllowed='move'
    e.dataTransfer.setData(pane?'application/x-ah-slot':'application/x-ah-platform',id)
    setDrag((pane?'slot:':'key:')+id)
  }
  function locate(id:string){
    expand('');setRail(false);aim(id)
    window.setTimeout(()=>aim(''),800)
    edit('main',p=>{p.view={x:0,y:0,z:1}},'',false)
    requestAnimationFrame(()=>document.getElementById('slot-'+id)?.scrollIntoView({block:'nearest',behavior:'smooth'}))
  }
  return {state,p,s,a,edit,notify,toast,popup,open,focus,expand,rail,setRail,drag,setDrag,drop,startDrag,pick,tool,setTool,target,locate,memory,
    reset:()=>{set(seed());open(null);expand('');setRail(false);setTool(false);notify('演示已重置')}}
}
const Context=createContext<ReturnType<typeof useWorkspace>|null>(null)
export function Hub({children}:{children:ReactNode}){const h=useWorkspace();return <Context.Provider value={h}>{children}</Context.Provider>}
export const useHub=()=>useContext(Context)!
export function Mark({k,size=28}:{k:Key;size?:number}){
  const Icon={wb:Bot,codex:Terminal,dsh:Waves,doubao:MessageCircle}[k]
  return <span className={'mark '+k} style={{width:size,height:size,borderRadius:size*.32}}><Icon size={Math.round(size*.63)} strokeWidth={2.15}/></span>
}
export function QuotaList(){
  const {a,open,startDrag,setDrag,drag,p}=useHub()
  return <section className="quotaList">
    <div className="line"><h3>平台额度</h3><button className="link" onClick={()=>open({kind:'library'})}>管理</button></div>
    {keys.map(k=>{
      const q=a[k],busy=occupied(p,k)
      return <button key={k} className={'balance '+level(q)} draggable={!busy} onDragStart={e=>startDrag(e,k)} onDragEnd={()=>setDrag('')}
        onClick={()=>open({kind:'quota',key:k,id:all(p).find(x=>x.attached&&x.key===k)?.id})} title={busy?'查看额度与处理方式':'查看额度，或拖入窗格'}>
        <Mark k={k} size={24}/><span>{names[k]}</span>{!busy&&<small className="dragHint">可拖入</small>}<b>{balance(k,q)}</b>
      </button>
    })}
    {drag.startsWith('slot:')&&<div className="release" onDragOver={e=>e.preventDefault()} onDrop={e=>{
      e.preventDefault();const id=e.dataTransfer.getData('application/x-ah-slot')
      setDrag('');if(all(p).some(x=>x.id===id&&x.attached))open({kind:'remove',id})
    }}>松开以移出到桌面</div>}
  </section>
}
export function Dialog({title,children}:{title:string;children:ReactNode}){
  const {open}=useHub()
  const el=useRef<HTMLDialogElement>(null)
  useEffect(()=>{const d=el.current!;d.showModal();return()=>d.close()},[])
  return <dialog ref={el} aria-label={title} onCancel={()=>open(null)} onClick={e=>{if(e.target===el.current)open(null)}}>
    <div className="dialogBody"><div className="line"><h2>{title}</h2><button className="icon" aria-label="关闭" onClick={()=>open(null)}><X/></button></div>{children}</div>
  </dialog>
}
export function mainStatus(p:Project,a:Workspace['accounts']){
  if(!p.main.attached)return p.main.key?'已移出':'待接入'
  if(!canWork(p.main,a))return '暂停调度'
  if(finished(p))return '已完成'
  return p.goal?'协作中':'待规划'
}
export function Summary({slot}:{slot:Slot}){
  const {a}=useHub()
  return <span className="inline"><Mark k={slot.key!}/><strong>{who(slot)}</strong><small>{balance(slot.key!,a[slot.key!])}</small></span>
}
