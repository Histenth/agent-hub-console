import type {
  PlatformAdapter,
  PlatformInfo,
  PlatformSource,
  PlatformStatus,
} from '../../../shared/types'

export type Tone = 'teal' | 'blue' | 'amber' | 'red' | 'slate' | 'violet' | 'pink'

const ADAPTER_LABELS: Record<PlatformAdapter, string> = {
  dsh: 'DSH',
  codex: 'Codex',
  workbuddy: 'WorkBuddy',
}

const ADAPTER_COLORS: Record<PlatformAdapter, string> = {
  dsh: '#22d3ee',
  codex: '#34d399',
  workbuddy: '#60a5fa',
}

const ADAPTER_GLYPHS: Record<PlatformAdapter, string> = {
  dsh: 'D',
  codex: 'C',
  workbuddy: 'W',
}

/** Unknown adapters get purple/pink, per the console palette. */
const FALLBACK_COLORS = ['#a78bfa', '#f472b6', '#c084fc', '#fb7185', '#f0abfc', '#8b5cf6']

export function isPlatformAdapter(value: string): value is PlatformAdapter {
  return value === 'dsh' || value === 'codex' || value === 'workbuddy'
}

export function adapterLabel(adapter: string | null | undefined): string {
  if (!adapter) return '未知适配器'
  return isPlatformAdapter(adapter) ? ADAPTER_LABELS[adapter] : adapter
}

export function platformAccent(adapter: string | null | undefined, name = ''): string {
  const normalizedAdapter = (adapter ?? '').trim().toLowerCase()
  if (isPlatformAdapter(normalizedAdapter)) return ADAPTER_COLORS[normalizedAdapter]

  const normalizedName = name.trim().toLowerCase()
  if (isPlatformAdapter(normalizedName)) return ADAPTER_COLORS[normalizedName]

  const seed = normalizedAdapter || normalizedName || 'platform'
  let hash = 2166136261
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return FALLBACK_COLORS[(hash >>> 0) % FALLBACK_COLORS.length]
}

export function platformGlyph(adapter: string | null | undefined, name = ''): string {
  const normalizedAdapter = (adapter ?? '').trim().toLowerCase()
  if (isPlatformAdapter(normalizedAdapter)) return ADAPTER_GLYPHS[normalizedAdapter]

  const normalizedName = name.trim().toLowerCase()
  if (isPlatformAdapter(normalizedName)) return ADAPTER_GLYPHS[normalizedName]

  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length >= 2) {
    return `${words[0].charAt(0)}${words[1].charAt(0)}`.toUpperCase()
  }
  return name.trim().slice(0, 2).toUpperCase() || '?'
}

export function platformStatusLabel(status: PlatformStatus | string): string {
  switch (status) {
    case 'connected':
      return '已连接'
    case 'installed':
      return '已安装'
    case 'missing':
      return '缺失'
    case 'disabled':
      return '已停用'
    case 'error':
      return '异常'
    default:
      return status || '未知'
  }
}

export function platformStatusTone(status: PlatformStatus | string): Tone {
  switch (status) {
    case 'connected':
      return 'teal'
    case 'installed':
      return 'blue'
    case 'missing':
    case 'error':
      return 'red'
    case 'disabled':
      return 'slate'
    default:
      return 'slate'
  }
}

export function sourceLabel(source: PlatformSource | string): string {
  switch (source) {
    case 'detected':
      return '自动检测'
    case 'manual':
      return '手动接入'
    default:
      return source || '未知来源'
  }
}

/** Lead options may only come from installed, enabled platforms that canLead. */
export function isLeadEligible(platform: PlatformInfo): boolean {
  return platform.installed && platform.enabled && platform.canLead
}

export function leadCandidates(platforms: PlatformInfo[] | null): PlatformInfo[] {
  return platforms ? platforms.filter(isLeadEligible) : []
}

export function findPlatform(
  platforms: PlatformInfo[] | null | undefined,
  reference: string | null | undefined,
): PlatformInfo | undefined {
  if (!reference || !platforms) return undefined
  const needle = reference.trim().toLowerCase()
  return platforms.find(
    (platform) =>
      platform.id.toLowerCase() === needle ||
      platform.name.toLowerCase() === needle ||
      platform.adapter.toLowerCase() === needle,
  )
}

export function taskStatusTone(status: string | null | undefined): Tone {
  const value = (status ?? '').trim().toLowerCase()
  if (/(blocked|fail|error|受阻|阻塞|失败)/.test(value)) return 'red'
  if (/(cancel|archive|取消|归档)/.test(value)) return 'slate'
  if (/(done|complete|closed|finish|resolve|完成)/.test(value)) return 'teal'
  if (/(progress|running|doing|active|wip|进行中|执行中)/.test(value)) return 'blue'
  if (/(todo|pending|queue|backlog|open|plan|wait|review|待|排队|评审)/.test(value)) {
    return 'amber'
  }
  return 'slate'
}

export function projectStatusTone(status: string | null | undefined): Tone {
  const value = (status ?? '').trim().toLowerCase()
  if (/(blocked|paused|hold|risk|暂停|阻塞|风险)/.test(value)) return 'amber'
  if (/(done|complete|closed|archived|finish|完成|归档|结束)/.test(value)) return 'slate'
  if (/(active|progress|running|open|进行中|活跃)/.test(value)) return 'teal'
  return 'blue'
}
