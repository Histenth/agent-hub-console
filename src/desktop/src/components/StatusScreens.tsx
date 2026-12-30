import type { ReactNode } from 'react'
import { Loader2, RefreshCw, WifiOff, TriangleAlert } from 'lucide-react'
import { BrandMark } from './Brand'

function ScreenShell({ children }: { children: ReactNode }) {
  return (
    <div className="screen">
      <div className="screen-brand">
        <BrandMark size={34} />
        <div>
          <div className="screen-brand-name">AgentHub</div>
          <div className="screen-brand-sub">多平台工作台</div>
        </div>
      </div>
      {children}
    </div>
  )
}

export function NoHostScreen() {
  return (
    <ScreenShell>
      <div className="screen-kicker">需要桌面宿主</div>
      <h1>把这一页放进 AgentHub 桌面里打开。</h1>
      <p className="screen-copy">
        当前页面没有检测到桌面主进程接口。真实平台窗口只有由 Electron 主进程接管后，才能被排布到任务室。
      </p>
      <div className="screen-note">
        <WifiOff size={16} aria-hidden="true" />
        <span>需要 Electron preload 注入 window.agenthubDesktop</span>
      </div>
      <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
        <RefreshCw size={15} aria-hidden="true" />
        重新加载
      </button>
    </ScreenShell>
  )
}

export function LoadingScreen() {
  return (
    <ScreenShell>
      <div className="screen-loading">
        <Loader2 size={20} className="spin" aria-hidden="true" />
        <span>正在读取任务与平台窗口…</span>
      </div>
    </ScreenShell>
  )
}

export function LoadErrorScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <ScreenShell>
      <div className="screen-kicker screen-kicker--error">
        <TriangleAlert size={14} aria-hidden="true" />
        连接失败
      </div>
      <h1>无法读取任务状态</h1>
      <p className="screen-copy">{message}</p>
      <button type="button" className="btn btn-primary" onClick={onRetry}>
        <RefreshCw size={15} aria-hidden="true" />
        重新连接
      </button>
    </ScreenShell>
  )
}
