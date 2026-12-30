import { useEffect } from 'react'
import {
  FolderKanban,
  Layers,
  LayoutDashboard,
  MessagesSquare,
  X,
  type LucideIcon,
} from 'lucide-react'
import type { Route } from '../hooks/useHashRoute'

interface SidebarProps {
  route: Route
  open: boolean
  onClose: () => void
  counts: {
    sessions: number | null
    projects: number | null
    platforms: number | null
  }
  platformStats: { total: number; connected: number } | null
}

interface NavItem {
  route: Route
  label: string
  icon: LucideIcon
  count: number | null
}

export function Sidebar({ route, open, onClose, counts, platformStats }: SidebarProps) {
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, onClose])

  const items: NavItem[] = [
    { route: 'overview', label: 'Overview', icon: LayoutDashboard, count: null },
    { route: 'sessions', label: 'Sessions', icon: MessagesSquare, count: counts.sessions },
    { route: 'projects', label: 'Projects', icon: FolderKanban, count: counts.projects },
    { route: 'platforms', label: 'Platforms', icon: Layers, count: counts.platforms },
  ]

  return (
    <>
      {open && (
        <button
          type="button"
          className="sidebar-scrim"
          aria-label="关闭导航菜单"
          onClick={onClose}
        />
      )}
      <aside id="app-sidebar" className={`sidebar${open ? ' is-open' : ''}`} aria-label="主导航">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 40 40" width="38" height="38" focusable="false">
              <defs>
                <linearGradient id="ah-brand-gradient" x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0" stopColor="#5eead4" />
                  <stop offset="0.55" stopColor="#2dd4bf" />
                  <stop offset="1" stopColor="#f2b84b" />
                </linearGradient>
              </defs>
              <rect
                x="1"
                y="1"
                width="38"
                height="38"
                rx="11"
                fill="#0b1425"
                stroke="rgba(148, 163, 184, 0.18)"
              />
              <path
                d="M12.6 28.4 19.4 10.6h1.4l6.8 17.8h-3.2l-1.5-4.2H17l-1.5 4.2h-2.9Zm5.1-6.8h4.6L20.1 15.6l-2.4 6Z"
                fill="url(#ah-brand-gradient)"
              />
              <circle cx="20.1" cy="9.4" r="1.5" fill="#f2b84b" />
            </svg>
          </span>
          <span className="brand-copy">
            <span className="brand-title">
              AgentHub <span className="brand-title__accent">Console</span>
            </span>
            <span className="brand-subtitle">Multi-agent operator</span>
          </span>
          <button
            type="button"
            className="icon-btn sidebar-close"
            aria-label="关闭导航"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <nav className="sidebar-nav" aria-label="主导航">
          <p className="nav-section-label">Workspace</p>
          {items.map((item) => {
            const Icon = item.icon
            const active = route === item.route
            return (
              <a
                key={item.route}
                href={`#/${item.route}`}
                className={`nav-link${active ? ' is-active' : ''}`}
                aria-current={active ? 'page' : undefined}
                onClick={onClose}
              >
                <Icon size={17} className="nav-icon" aria-hidden="true" />
                <span className="nav-label">{item.label}</span>
                {item.count !== null && <span className="nav-count">{item.count}</span>}
              </a>
            )
          })}
        </nav>

        <div className="sidebar-foot">
          <div className="sidebar-status">
            <span
              className={`sidebar-status__dot${
                platformStats && platformStats.connected > 0 ? ' is-live' : ''
              }`}
              aria-hidden="true"
            />
            <span className="sidebar-status__text">
              <strong>Local console</strong>
              <span>
                {platformStats
                  ? `${platformStats.total} 个平台 · ${platformStats.connected} 已连接`
                  : '等待平台数据…'}
              </span>
            </span>
          </div>
          <p className="sidebar-footnote">AgentHub Console 只读取各平台已有的会话记录。</p>
        </div>
      </aside>
    </>
  )
}
