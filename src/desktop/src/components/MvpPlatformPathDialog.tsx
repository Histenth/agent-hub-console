import { useState } from 'react'
import { FolderOpen, Loader2 } from 'lucide-react'
import type { AgentHubPlatformsApi, DesktopPlatformPathCandidate } from '../../../shared/platforms'
import { MvpDialog } from './MvpDialog'

interface Props {
  platformBridge: AgentHubPlatformsApi | null
  onClose: () => void
  onRegistered: () => void | Promise<void>
}

export function MvpPlatformPathDialog({ platformBridge, onClose, onRegistered }: Props) {
  const [pathValue, setPathValue] = useState('')
  const [probing, setProbing] = useState(false)
  const [candidates, setCandidates] = useState<DesktopPlatformPathCandidate[]>([])
  const [error, setError] = useState<string | null>(null)
  const [registering, setRegistering] = useState<string | null>(null)

  async function probe() {
    if (!platformBridge || probing) return
    setProbing(true)
    setCandidates([])
    setError(null)
    try {
      const result = await platformBridge.probePlatformPath(pathValue)
      if (!result.ok || !result.candidates || !result.candidates.length) throw new Error(result.error || '没有找到受支持的 AI 平台程序')
      setCandidates(result.candidates)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setProbing(false)
    }
  }

  async function register(candidate: DesktopPlatformPathCandidate) {
    if (!platformBridge || registering) return
    setRegistering(candidate.platformId)
    setError(null)
    try {
      const result = await platformBridge.registerPlatformPath(candidate.platformId, candidate.executablePath)
      if (!result.ok) throw new Error(result.error || '保存平台位置失败')
      await onRegistered()
      onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setRegistering(null)
    }
  }

  return (
    <MvpDialog title="添加平台" busy={Boolean(registering)} onClose={onClose}>
      <form onSubmit={event => { event.preventDefault(); void probe() }}>
        <div className="mvp-path-row">
          <FolderOpen size={14} aria-hidden="true" />
          <input className="mvp-dialog-input" value={pathValue} onChange={event => setPathValue(event.target.value)} aria-label="平台安装位置" placeholder="安装文件夹或 .exe 路径" disabled={probing || Boolean(registering)} />
          <button type="submit" className="btn btn-primary btn-sm" disabled={!platformBridge || probing || Boolean(registering) || !pathValue.trim()}>{probing ? <Loader2 size={12} className="mvp-spin" aria-hidden="true" /> : null}检测</button>
        </div>
        {error ? <div className="mvp-error" role="alert"><span>{error}</span></div> : null}
        {candidates.length ? (
          <div className="mvp-path-results">
            {candidates.map(candidate => (
              <div className="mvp-path-candidate" key={candidate.platformId + candidate.executablePath}>
                <div className="mvp-path-candidate-main">
                  <strong>{candidate.platformName}</strong>
                  <span title={candidate.executablePath}>{candidate.executablePath}</span>
                  {candidate.fileVersion || candidate.companyName ? <small>{[candidate.fileVersion, candidate.companyName].filter(Boolean).join(' · ')}</small> : null}
                </div>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => { void register(candidate) }} disabled={Boolean(registering)}>{registering === candidate.platformId ? <Loader2 size={12} className="mvp-spin" aria-hidden="true" /> : null}使用此程序</button>
              </div>
            ))}
          </div>
        ) : null}
      </form>
    </MvpDialog>
  )
}
