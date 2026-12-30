import type {
  PlatformCreateInput,
  PlatformInfo,
  PlatformUpdateInput,
  ProjectInfo,
  SessionDetail,
  SessionListResponse,
} from '../../shared/types'

const API_BASE = '/api'

/** Error thrown for every failed API request, including network failures. */
export class ApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body } = options
  let response: Response

  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError('无法连接到本地服务，请确认 AgentHub Console 服务端已启动。', 0)
  }

  if (!response.ok) {
    let message = `请求失败（HTTP ${response.status}）`
    try {
      const payload: unknown = await response.json()
      if (payload && typeof payload === 'object' && 'error' in payload) {
        const value = (payload as { error?: unknown }).error
        if (typeof value === 'string' && value.trim()) message = value
      }
    } catch {
      // Keep the generic HTTP message when the error body is not JSON.
    }
    throw new ApiError(message, response.status)
  }

  if (response.status === 204) return undefined as T

  try {
    return (await response.json()) as T
  } catch {
    throw new ApiError('服务端返回了无法解析的响应。', response.status)
  }
}

export function listPlatforms(): Promise<PlatformInfo[]> {
  return request<PlatformInfo[]>('/platforms')
}

export function createPlatform(input: PlatformCreateInput): Promise<PlatformInfo> {
  return request<PlatformInfo>('/platforms', { method: 'POST', body: input })
}

export function updatePlatform(id: string, input: PlatformUpdateInput): Promise<PlatformInfo> {
  return request<PlatformInfo>(`/platforms/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: input,
  })
}

export function deletePlatform(id: string): Promise<void> {
  return request<void>(`/platforms/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export interface SessionQuery {
  platform?: string
  limit?: number
  offset?: number
}

export function listSessions(query: SessionQuery = {}): Promise<SessionListResponse> {
  const params = new URLSearchParams()
  if (query.platform) params.set('platform', query.platform)
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.offset !== undefined) params.set('offset', String(query.offset))
  const search = params.toString()
  return request<SessionListResponse>(`/sessions${search ? `?${search}` : ''}`)
}

export function getSession(platformId: string, sessionId: string): Promise<SessionDetail> {
  return request<SessionDetail>(
    `/sessions/${encodeURIComponent(platformId)}/${encodeURIComponent(sessionId)}`,
  )
}

export function listProjects(): Promise<ProjectInfo[]> {
  return request<ProjectInfo[]>('/projects')
}

export function getProject(slug: string): Promise<ProjectInfo> {
  return request<ProjectInfo>(`/projects/${encodeURIComponent(slug)}`)
}

export function setProjectLead(slug: string, lead: string | null): Promise<ProjectInfo> {
  return request<ProjectInfo>(`/projects/${encodeURIComponent(slug)}/lead`, {
    method: 'PUT',
    body: { lead },
  })
}

export function refreshAll(): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>('/refresh', { method: 'POST' })
}

export const api = {
  listPlatforms,
  createPlatform,
  updatePlatform,
  deletePlatform,
  listSessions,
  getSession,
  listProjects,
  getProject,
  setProjectLead,
  refreshAll,
}
