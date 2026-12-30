import { useCallback, useEffect, useMemo, useState } from "react"
import { Archive, ArchiveRestore, ChevronRight, CircleAlert, Folder, FolderOpen, Library, Loader2, MessageSquarePlus, Plus, RefreshCw, ScrollText, Search, Trash2, X } from "lucide-react"
import type { DesktopConversationSummary, DesktopKnowledgeResult, DesktopProjectInfo, DesktopSaveRuleResult, DesktopUserConfirmationRequest } from "../../../shared/desktop"
import type { DesktopPlatformInfo } from "../../../shared/platforms"
import { conversationTimeLabel, filterSidebarProjects, timeLabel, type RoleDraft } from "../mvp-helpers"
import { MvpDialog } from "./MvpDialog"
import { BrandMark } from "./Brand"
import { MvpConversationView } from "./MvpConversationView"
import { MvpProjectSettings } from "./MvpProjectSettings"
import { MvpRulesPanel } from "./MvpRulesPanel"
import { MvpSkillsPanel } from "./MvpSkillsPanel"
import { MvpArchivePanel } from "./MvpArchivePanel"
import "./mvp-workbench.css"

type MvpSection = "projects" | "rules" | "skills" | "archive"

export function MvpWorkbench() {
  const bridge = useMemo(() => window.agenthubDesktop ?? null, [])
  const platformBridge = useMemo(() => window.agenthubPlatforms ?? null, [])
  const [section, setSection] = useState<MvpSection>("projects")
  const [projects, setProjects] = useState<DesktopProjectInfo[]>([])
  const [currentProjectId, setCurrentProjectId] = useState("")
  const [projectsLoading, setProjectsLoading] = useState(true)
  const [conversations, setConversations] = useState<DesktopConversationSummary[]>([])
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null)
  const [platforms, setPlatforms] = useState<DesktopPlatformInfo[]>([])
  const [knowledge, setKnowledge] = useState<DesktopKnowledgeResult | null>(null)
  const [knowledgeLoading, setKnowledgeLoading] = useState(false)
  const [knowledgeError, setKnowledgeError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(new Set())
  const [showArchivedProjects, setShowArchivedProjects] = useState<Set<string>>(new Set())
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  // Drafts survive navigation, but never cross the createConversation IPC boundary.
  const [drafts, setDrafts] = useState(new Map<string, RoleDraft>())
  function updateDraft(projectId: string, draft: RoleDraft | null) {
    setDrafts(previous => {
      const next = new Map(previous)
      if (draft) next.set(projectId, draft)
      else next.delete(projectId)
      return next
    })
  }
  const [creatingConversation, setCreatingConversation] = useState(false)
  const [showCreateProject, setShowCreateProject] = useState(false)
  const [newProjectName, setNewProjectName] = useState("")
  const [creatingProject, setCreatingProject] = useState(false)
  const [createProjectError, setCreateProjectError] = useState<string | null>(null)
  const [userConfirmations, setUserConfirmations] = useState<DesktopUserConfirmationRequest[]>([])
  const [confirmationBusy, setConfirmationBusy] = useState(false)
  const [deletingConversationId, setDeletingConversationId] = useState<string | null>(null)
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<{ kind: "conversation"; conversation: DesktopConversationSummary } | { kind: "project"; project: DesktopProjectInfo } | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)

  const refreshProjects = useCallback(async () => {
    if (!bridge) return
    try {
      const result = await bridge.getProjects()
      setProjects(Array.isArray(result.projects) ? result.projects : [])
      setCurrentProjectId(result.currentProjectId || "")
      if (result.error) setError(result.error)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setProjectsLoading(false)
    }
  }, [bridge])

  const refreshConversations = useCallback(async () => {
    if (!bridge) return
    try {
      const result = await bridge.listConversations()
      if (result.ok) setConversations(Array.isArray(result.conversations) ? result.conversations : [])
      else setError(result.error || "读取对话列表失败")
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [bridge])

  const refreshPlatforms = useCallback(async () => {
    if (!platformBridge) return
    try {
      const result = await platformBridge.getPlatforms()
      setPlatforms(Array.isArray(result) ? result : [])
    } catch {}
  }, [platformBridge])

  const refreshKnowledge = useCallback(async () => {
    if (!bridge || typeof bridge.getKnowledge !== "function") return
    setKnowledgeLoading(true)
    setKnowledgeError(null)
    try {
      const result = await bridge.getKnowledge()
      if (result.ok) setKnowledge(result)
      else setKnowledgeError(result.error || "读取规则与技能失败")
    } catch (caught) {
      setKnowledgeError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setKnowledgeLoading(false)
    }
  }, [bridge])

  useEffect(() => {
    if (!bridge || typeof bridge.onUserConfirmationRequest !== 'function') return
    return bridge.onUserConfirmationRequest(request => {
      if (!request || !request.requestId) return
      setUserConfirmations(previous => previous.some(item => item.requestId === request.requestId) ? previous : [...previous, request])
    })
  }, [bridge])

  const resolveConfirmation = useCallback(async (approved: boolean) => {
    const current = userConfirmations[0]
    if (!current || confirmationBusy || !bridge) return
    setConfirmationBusy(true)
    try {
      const result = await bridge.resolveUserConfirmation(current.requestId, approved)
      if (!result.ok) setError(result.error || '无法提交确认结果')
      setUserConfirmations(previous => previous.filter(item => item.requestId !== current.requestId))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setConfirmationBusy(false)
    }
  }, [bridge, confirmationBusy, userConfirmations])

  useEffect(() => {
    void refreshProjects()
    void refreshConversations()
    void refreshPlatforms()
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refreshPlatforms() }, 7000)
    return () => window.clearInterval(timer)
  }, [refreshConversations, refreshPlatforms, refreshProjects])

  useEffect(() => {
    if (section === "rules" || section === "skills") void refreshKnowledge()
  }, [refreshKnowledge, section])

  const currentProject = useMemo(() => projects.find(project => project.id === currentProjectId) || null, [currentProjectId, projects])
  const conversationsByProject = useMemo(() => {
    const grouped = new Map<string, DesktopConversationSummary[]>()
    for (const conversation of conversations) {
      const list = grouped.get(conversation.projectId) || []
      list.push(conversation)
      grouped.set(conversation.projectId, list)
    }
    return grouped
  }, [conversations])
  const visibleProjects = useMemo(() => filterSidebarProjects(projects, conversationsByProject, searchQuery), [conversationsByProject, projects, searchQuery])
  const searchActive = Boolean(searchQuery.trim())

  const clearConversationSession = useCallback(async () => {
    if (!bridge) return
    try { await bridge.setActiveConversation(null) } catch {}
    try { await bridge.stopMainAgent() } catch {}
  }, [bridge])

  const openProject = useCallback(async (projectId: string) => {
    if (!bridge || !projectId) return
    setError(null)
    setSection("projects")
    await clearConversationSession()
    setActiveConversationId(null)
    if (projectId !== currentProjectId) {
      const result = await bridge.setActiveProject(projectId)
      if (!result.ok) { setError(result.error || "切换项目失败"); return }
      setCurrentProjectId(projectId)
      await refreshProjects()
      void refreshPlatforms()
    }
    setCollapsedProjects(previous => { const next = new Set(previous); next.delete(projectId); return next })
  }, [bridge, clearConversationSession, currentProjectId, refreshPlatforms, refreshProjects])

  const openConversation = useCallback(async (conversationId: string) => {
    if (!bridge) return
    const conversation = conversations.find(item => item.id === conversationId)
    if (!conversation) { setError("找不到该对话"); return }
    setError(null)
    setSection("projects")
    if (conversationId === activeConversationId) return
    await clearConversationSession()
    setActiveConversationId(null)
    if (conversation.projectId !== currentProjectId) {
      const result = await bridge.setActiveProject(conversation.projectId)
      if (!result.ok) { setError(result.error || "切换项目失败"); return }
      setCurrentProjectId(conversation.projectId)
      await refreshProjects()
      void refreshPlatforms()
    }
    const result = await bridge.setActiveConversation(conversationId)
    if (!result.ok) { setError(result.error || "打开对话失败"); return }
    setActiveConversationId(conversationId)
    setCollapsedProjects(previous => { const next = new Set(previous); next.delete(conversation.projectId); return next })
  }, [activeConversationId, bridge, clearConversationSession, conversations, currentProjectId, refreshPlatforms, refreshProjects])

  const createConversation = useCallback(async (projectId: string) => {
    if (!bridge || creatingConversation || drafts.has(projectId)) return
    setError(null)
    setSection("projects")
    setCreatingConversation(true)
    try {
      await clearConversationSession()
      setActiveConversationId(null)
      if (projectId !== currentProjectId) {
        const switched = await bridge.setActiveProject(projectId)
        if (!switched.ok) throw new Error(switched.error || "切换项目失败")
        setCurrentProjectId(projectId)
        await refreshProjects()
        void refreshPlatforms()
      }
      const result = await bridge.createConversation(projectId)
      if (!result.ok || !result.conversation) throw new Error(result.error || "新建对话失败")
      const opened = await bridge.setActiveConversation(result.conversation.id)
      if (!opened.ok) throw new Error(opened.error || "打开新对话失败")
      await refreshConversations()
      setActiveConversationId(result.conversation.id)
      setCollapsedProjects(previous => { const next = new Set(previous); next.delete(projectId); return next })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
      setActiveConversationId(null)
    } finally {
      setCreatingConversation(false)
    }
  }, [bridge, clearConversationSession, creatingConversation, currentProjectId, drafts, refreshConversations, refreshPlatforms, refreshProjects])

  const archiveConversation = useCallback(async (conversation: DesktopConversationSummary, archived: boolean) => {
    if (!bridge) return
    try {
      if (conversation.id === activeConversationId) {
        await clearConversationSession()
        setActiveConversationId(null)
      }
      const result = await bridge.updateConversation(conversation.id, { archived })
      if (!result.ok) throw new Error(result.error || (archived ? "归档对话失败" : "恢复对话失败"))
      await refreshConversations()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [activeConversationId, bridge, clearConversationSession, refreshConversations])

  const deleteConversation = useCallback(async (conversation: DesktopConversationSummary) => {
    if (!bridge || deletingConversationId) return
    setDeletingConversationId(conversation.id)
    setError(null)
    try {
      if (conversation.id === activeConversationId) {
        await clearConversationSession()
        setActiveConversationId(null)
      }
      const result = await bridge.deleteConversation(conversation.id)
      if (!result.ok) throw new Error(result.error || "删除对话失败")
      await refreshConversations()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setDeletingConversationId(null)
    }
  }, [activeConversationId, bridge, clearConversationSession, deletingConversationId, refreshConversations])

  const createProject = useCallback(async () => {
    if (!bridge || creatingProject) return
    const name = newProjectName.trim()
    if (!name) { setCreateProjectError("请填写项目名称"); return }
    setCreatingProject(true)
    setCreateProjectError(null)
    try {
      const result = await bridge.createProject({ name })
      if (!result.ok || !result.project) throw new Error(result.error || "新建项目失败")
      const newProjectId = result.project.id
      setShowCreateProject(false)
      setNewProjectName("")
      await refreshProjects()
      await openProject(newProjectId)
    } catch (caught) {
      setCreateProjectError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setCreatingProject(false)
    }
  }, [bridge, creatingProject, newProjectName, openProject, refreshProjects])

  const deleteProject = useCallback(async (project: DesktopProjectInfo) => {
    if (!bridge || deletingProjectId) return
    setDeletingProjectId(project.id)
    setError(null)
    try {
      const result = await bridge.deleteProject(project.id)
      if (!result.ok) throw new Error(result.error || "删除项目失败")
      const wasCurrent = project.id === currentProjectId
      await refreshProjects()
      await refreshConversations()
      if (wasCurrent) {
        setActiveConversationId(null)
        if (result.nextProjectId) setCurrentProjectId(result.nextProjectId)
        else setCurrentProjectId("")
      }
      setCollapsedProjects(previous => { const next = new Set(previous); next.delete(project.id); return next })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setDeletingProjectId(null)
    }
  }, [bridge, currentProjectId, deletingProjectId, refreshConversations, refreshProjects])

  const confirmDelete = useCallback(async () => {
    const target = deleteTarget
    if (!target || deleteBusy) return
    setDeleteBusy(true)
    try {
      if (target.kind === "conversation") await deleteConversation(target.conversation)
      else await deleteProject(target.project)
      setDeleteTarget(null)
    } finally {
      setDeleteBusy(false)
    }
  }, [deleteBusy, deleteConversation, deleteProject, deleteTarget])

  const openSection = useCallback(async (nextSection: MvpSection) => {
    setError(null)
    if (nextSection === "projects") {
      void openProject(currentProjectId)
      return
    }
    await clearConversationSession()
    setActiveConversationId(null)
    setSection(nextSection)
  }, [clearConversationSession, currentProjectId, openProject])

  const handleConversationUpdated = useCallback((summary: DesktopConversationSummary) => {
    setConversations(previous => {
      const exists = previous.some(item => item.id === summary.id)
      const next = exists ? previous.map(item => item.id === summary.id ? summary : item) : [...previous, summary]
      return next.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
    })
  }, [])

  const toggleProject = useCallback((projectId: string) => {
    setCollapsedProjects(previous => {
      const next = new Set(previous)
      if (next.has(projectId)) next.delete(projectId)
      else next.add(projectId)
      return next
    })
  }, [])

  const toggleArchived = useCallback((projectId: string) => {
    setShowArchivedProjects(previous => {
      const next = new Set(previous)
      if (next.has(projectId)) next.delete(projectId)
      else next.add(projectId)
      return next
    })
  }, [])

  const saveRuleContent = useCallback(async (relativePath: string, content: string, baseSha256: string): Promise<DesktopSaveRuleResult> => {
    if (!bridge || typeof bridge.saveRule !== "function") return { ok: false, error: "当前客户端不支持编辑规则" }
    return bridge.saveRule(relativePath, content, baseSha256)
  }, [bridge])

  const renderConversationRow = (conversation: DesktopConversationSummary, archived: boolean) => {
    const active = conversation.id === activeConversationId
    const stamp = conversationTimeLabel(conversation.updatedAt)
    return (
      <div key={conversation.id} className={"mvp-conversation-row" + (active ? " is-active" : "") + (archived ? " is-archived" : "")}>
        <button type="button" className="mvp-conversation-open" aria-current={active ? "page" : undefined} onClick={() => { void openConversation(conversation.id) }} title={(conversation.title || "新对话") + (stamp ? " · " + timeLabel(conversation.updatedAt) : "")}>
          <span>{conversation.title || "新对话"}</span>
          {stamp ? <time className="mvp-conversation-time" dateTime={conversation.updatedAt}>{stamp}</time> : null}
        </button>
        <button type="button" className="mvp-conversation-archive" onClick={() => { void archiveConversation(conversation, !archived) }} title={archived ? "恢复对话" : "归档对话"} aria-label={archived ? "恢复对话" : "归档对话"}>
          {archived ? <ArchiveRestore size={13} aria-hidden="true" /> : <Archive size={13} aria-hidden="true" />}
        </button>
        <button type="button" className="mvp-conversation-delete" onClick={() => { setDeleteTarget({ kind: "conversation", conversation }) }} disabled={deletingConversationId === conversation.id} title="删除对话" aria-label={"删除对话：" + (conversation.title || "新对话")}>
          <Trash2 size={13} aria-hidden="true" />
        </button>
      </div>
    )
  }

  if (!bridge) {
    return <div className="mvp-shell"><div className="mvp-list-empty">当前客户端不支持 AgentHub 桌面桥接。</div></div>
  }

  return (
    <div className="mvp-shell">
      <header className="mvp-topbar">
        <div className="mvp-brand">
          <BrandMark size={24} />
          <strong>AgentHub</strong>
        </div>
        <div className="mvp-breadcrumb">
          {section === "projects" && activeConversationId && <><span>{currentProject?.title}</span><ChevronRight size={14} aria-hidden="true" /></>}
          {section === "rules" ? "规则" : section === "skills" ? "技能" : section === "archive" ? "归档" : activeConversationId ? "对话" : "项目配置"}
        </div>
      </header>
      <div className="mvp-body">
        <aside className="mvp-sidebar mvp-sidebar--projects" aria-label="项目导航">
          <div className="mvp-sidebar-top">
            <button type="button" className="btn mvp-new-project" onClick={() => { setShowCreateProject(true); setCreateProjectError(null) }}><Plus size={15} aria-hidden="true" />新建项目</button>
          </div>
          <div className="mvp-project-nav">
            <div className="mvp-project-heading">
              <span>项目</span>
              <button type="button" className={"mvp-sidebar-icon" + (searchOpen ? " is-active" : "")} onClick={() => { if (searchOpen) { setSearchOpen(false); setSearchQuery("") } else { setSearchOpen(true) } }} aria-label={searchOpen ? "关闭搜索" : "搜索项目和对话"} title={searchOpen ? "关闭搜索" : "搜索项目和对话"} aria-expanded={searchOpen}>
                {searchOpen ? <X size={14} aria-hidden="true" /> : <Search size={14} aria-hidden="true" />}
              </button>
            </div>
            {searchOpen ? (
              <div className="mvp-project-search">
                <Search size={13} aria-hidden="true" />
                <input autoFocus value={searchQuery} onChange={event => setSearchQuery(event.target.value)} onKeyDown={event => { if (event.key === "Escape") { setSearchOpen(false); setSearchQuery("") } }} placeholder="搜索项目或对话" aria-label="搜索项目和对话" />
                {searchQuery ? <button type="button" onClick={() => setSearchQuery("")} aria-label="清空搜索" title="清空搜索"><X size={12} aria-hidden="true" /></button> : null}
              </div>
            ) : null}
          </div>
          <div className="mvp-project-tree" aria-label="项目与对话">
            {projectsLoading && !projects.length ? <div className="mvp-tree-empty"><Loader2 size={15} className="mvp-spin" aria-hidden="true" />读取项目…</div> : null}
            {!projectsLoading && !projects.length ? <div className="mvp-tree-empty">还没有项目，先点上方新建项目。</div> : null}
            {searchActive && projects.length && !visibleProjects.length ? <div className="mvp-tree-empty">没有匹配的项目或对话。</div> : null}
            {visibleProjects.map(({ project, conversations: visibleConversations }) => {
              const activeConversations = visibleConversations.filter(conversation => !conversation.archivedAt)
              const archivedConversations = visibleConversations.filter(conversation => Boolean(conversation.archivedAt))
              const collapsed = !searchActive && collapsedProjects.has(project.id)
              const showingArchived = searchActive || showArchivedProjects.has(project.id)
              const isCurrent = section === "projects" && project.id === currentProjectId && !activeConversationId
              const hasDraft = drafts.has(project.id)
              return (
                <section key={project.id} className={"mvp-tree-project" + (isCurrent ? " is-current" : "")}>
                  <div className="mvp-project-row">
                    <button type="button" className="mvp-project-toggle" aria-expanded={!collapsed} onClick={() => { if (!searchActive) toggleProject(project.id) }} disabled={searchActive} aria-label={collapsed ? "展开项目" : "收起项目"} title={searchActive ? "搜索时保持项目展开" : (collapsed ? "展开项目" : "收起项目")}>{collapsed ? <Folder size={14} aria-hidden="true" /> : <FolderOpen size={14} aria-hidden="true" />}</button>
                    <button type="button" className={"mvp-project-open" + (isCurrent ? " is-current" : "")} onClick={() => { void openProject(project.id) }} aria-current={isCurrent ? "page" : undefined} title={"打开项目配置：" + (project.title || project.name)}>
                      <span>{project.title || project.name}</span>{hasDraft && <small>草稿</small>}
                    </button>
                    <button type="button" className="mvp-project-new-chat" onClick={() => { void createConversation(project.id) }} disabled={creatingConversation || hasDraft} title={hasDraft ? "请在项目配置中保存或撤销草稿" : "用已保存的配置新建对话"} aria-label={project.title + " · 新建对话"}><MessageSquarePlus size={14} aria-hidden="true" /></button>
                    <button type="button" className="mvp-project-delete" onClick={() => { setDeleteTarget({ kind: "project", project }) }} disabled={deletingProjectId === project.id} title="删除项目" aria-label={"删除项目：" + (project.title || project.name)}><Trash2 size={13} aria-hidden="true" /></button>
                  </div>
                  {!collapsed ? (
                    <div className="mvp-conversation-tree">
                      {activeConversations.map(conversation => renderConversationRow(conversation, false))}
                      {!activeConversations.length && !archivedConversations.length ? <span className="mvp-tree-empty">还没有对话</span> : null}
                      {archivedConversations.length ? (searchActive ? (
                        archivedConversations.map(conversation => renderConversationRow(conversation, true))
                      ) : (
                        <>
                          <button type="button" className="mvp-archived-toggle" aria-expanded={showingArchived} onClick={() => toggleArchived(project.id)}>{showingArchived ? "收起归档" : "已归档"} <span>{archivedConversations.length}</span></button>
                          {showingArchived ? archivedConversations.map(conversation => renderConversationRow(conversation, true)) : null}
                        </>
                      )) : null}
                    </div>
                  ) : null}
                </section>
              )
            })}
          </div>
          <nav className="mvp-nav mvp-nav-bottom" aria-label="其他导航">
            <button type="button" className={"mvp-nav-item" + (section === "rules" ? " is-active" : "")} onClick={() => { void openSection("rules") }}><ScrollText size={16} aria-hidden="true" /><span>规则</span></button>
            <button type="button" className={"mvp-nav-item" + (section === "skills" ? " is-active" : "")} onClick={() => { void openSection("skills") }}><Library size={16} aria-hidden="true" /><span>技能</span></button>
            <button type="button" className={"mvp-nav-item" + (section === "archive" ? " is-active" : "")} onClick={() => { void openSection("archive") }}><Archive size={16} aria-hidden="true" /><span>归档</span></button>
          </nav>
        </aside>

        <div className="mvp-content">
          {section === "rules" ? (
            <MvpRulesPanel knowledge={knowledge} loading={knowledgeLoading} error={knowledgeError} onRefresh={refreshKnowledge} onSaveRule={saveRuleContent} />
          ) : section === "skills" ? (
            <MvpSkillsPanel knowledge={knowledge} loading={knowledgeLoading} error={knowledgeError} onRefresh={() => { void refreshKnowledge() }} />
          ) : section === "archive" ? (
            <MvpArchivePanel bridge={bridge} platforms={platforms} />
          ) : (
            <>
              {error ? (
                <div className="mvp-error mvp-content-banner" role="alert">
                  <CircleAlert size={15} aria-hidden="true" /><span>{error}</span>
                  <button type="button" className="btn btn-ghost btn-sm mvp-banner-close" onClick={() => setError(null)} aria-label="关闭错误提示"><X size={13} aria-hidden="true" /></button>
                </div>
              ) : null}
              {activeConversationId && currentProject ? (
                <MvpConversationView
                  key={activeConversationId}
                  bridge={bridge}
                  platformBridge={platformBridge}
                  conversationId={activeConversationId}
                  project={currentProject}
                  platforms={platforms}
                  onConversationUpdated={handleConversationUpdated}
                  onRefreshPlatforms={refreshPlatforms}
                />
              ) : currentProject ? (
                <MvpProjectSettings
                  key={currentProject.id}
                  bridge={bridge}
                  platformBridge={platformBridge}
                  project={currentProject}
                  platforms={platforms}
                  onRefreshPlatforms={refreshPlatforms}
                  draft={drafts.get(currentProject.id) ?? null}
                  onDraftChange={draft => updateDraft(currentProject.id, draft)}
                  creating={creatingConversation}
                  onNewConversation={() => { void createConversation(currentProject.id) }}
                  onProjectRenamed={refreshProjects}
                />
              ) : (
                <div className="mvp-list-empty">还没有可显示的项目，请先新建一个项目。</div>
              )}
            </>
          )}
        </div>
      </div>

      {userConfirmations[0] ? (
        <MvpDialog title="主 Agent 请求确认" busy={confirmationBusy} onClose={() => { void resolveConfirmation(false) }}>
          <div style={{ display: "grid", gap: 10 }}>
            <p className="mvp-dialog-hint">主 Agent 请求执行下面的受保护操作。只有你在这里明确确认，AgentHub 才会修改调度权、人工凭据或派发结果；模型自己填写的确认参数不算数。</p>
            <strong>{userConfirmations[0].title}</strong>
            {userConfirmations[0].summary ? <p style={{ margin: 0 }}>{userConfirmations[0].summary}</p> : null}
            {userConfirmations[0].details.length ? <ul style={{ margin: 0, paddingLeft: 20, display: "grid", gap: 4 }}>{userConfirmations[0].details.map((detail, index) => <li key={index}>{detail}</li>)}</ul> : null}
            <div className="mvp-head-actions" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn btn-ghost btn-sm" disabled={confirmationBusy} onClick={() => { void resolveConfirmation(false) }}>拒绝</button>
              <button type="button" className="btn btn-primary btn-sm" disabled={confirmationBusy} onClick={() => { void resolveConfirmation(true) }}>{confirmationBusy ? "正在提交…" : "确认执行"}</button>
            </div>
          </div>
        </MvpDialog>
      ) : null}

      {deleteTarget ? (
        <MvpDialog title={deleteTarget.kind === "conversation" ? "删除对话" : "删除项目"} busy={deleteBusy} onClose={() => { if (!deleteBusy) setDeleteTarget(null) }}>
          <div className="mvp-confirm">
            <p className="mvp-confirm-target">{deleteTarget.kind === "conversation" ? (deleteTarget.conversation.title || "新对话") : (deleteTarget.project.title || deleteTarget.project.name)}</p>
            {deleteTarget.kind === "conversation" ? (
              <>
                <p>会删除 AgentHub 中的本地记录、对话事件和未被其他对话引用的附件，删除后无法恢复。</p>
                <p className="mvp-muted">平台原生会话不会被删除。</p>
              </>
            ) : (
              <>
                <p>项目文件夹会移到 Windows 回收站，并删除该项目的 AgentHub 对话记录。</p>
                <p className="mvp-muted">平台原生会话不受影响。如果这是当前项目，会自动切换到下一个项目；没有其他项目时会回到空项目库，之后可以新建项目。</p>
              </>
            )}
          </div>
          <div className="mvp-card-actions mvp-dialog-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDeleteTarget(null)} disabled={deleteBusy}>取消</button>
            <button type="button" className="btn btn-sm mvp-danger-button" onClick={() => { void confirmDelete() }} disabled={deleteBusy}>
              {deleteBusy ? <Loader2 size={13} className="mvp-spin" aria-hidden="true" /> : <Trash2 size={13} aria-hidden="true" />}{deleteBusy ? "删除中…" : (deleteTarget.kind === "conversation" ? "删除对话" : "删除项目")}
            </button>
          </div>
        </MvpDialog>
      ) : null}

      {showCreateProject ? (        <MvpDialog title="新建项目" busy={creatingProject} onClose={() => { setShowCreateProject(false); setCreateProjectError(null) }}>
            <form onSubmit={event => { event.preventDefault(); void createProject() }}>
              <input className="mvp-dialog-input" value={newProjectName} onChange={event => setNewProjectName(event.target.value)} aria-label="项目名称" placeholder="项目名称" autoFocus maxLength={80} disabled={creatingProject} />
              {createProjectError ? <div className="mvp-error" role="alert"><CircleAlert size={14} aria-hidden="true" /><span>{createProjectError}</span></div> : null}
              <div className="mvp-card-actions mvp-dialog-actions">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setShowCreateProject(false); setCreateProjectError(null) }} disabled={creatingProject}>取消</button>
                <button type="submit" className="btn btn-primary btn-sm" disabled={creatingProject || !newProjectName.trim()}>{creatingProject ? <Loader2 size={13} className="mvp-spin" aria-hidden="true" /> : null}创建项目</button>
              </div>
            </form>
        </MvpDialog>
      ) : null}
    </div>
  )
}
