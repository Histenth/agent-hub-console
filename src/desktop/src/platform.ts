import type { DesktopPlatformId } from '../../shared/desktop'

export type PlatformTone = 'dsh' | 'codex' | 'workbuddy' | 'doubao' | 'other' | 'unknown'

export interface PlatformInfo {
  /** Label shown on badges, per the desktop contract: DSH / Codex / WorkBuddy. */
  label: string
  tone: PlatformTone
}

const KNOWN_PLATFORMS: Record<string, PlatformInfo> = {
  dsh: { label: 'DSH', tone: 'dsh' },
  codex: { label: 'Codex', tone: 'codex' },
  workbuddy: { label: 'WorkBuddy', tone: 'workbuddy' },
  doubao: { label: '豆包', tone: 'doubao' },
}

export function resolvePlatform(
  platformId: DesktopPlatformId | string | null | undefined,
  platformName?: string | null,
): PlatformInfo {
  const normalized = typeof platformId === 'string' ? platformId.toLowerCase() : ''
  const known = KNOWN_PLATFORMS[normalized]
  if (known) return known
  const fallbackName = platformName?.trim()
  if (normalized === 'other') {
    return { label: fallbackName || '其他', tone: 'other' }
  }
  if (normalized === 'unknown' || !normalized) {
    return { label: fallbackName || '未知', tone: 'unknown' }
  }
  return { label: fallbackName || '未知', tone: 'unknown' }
}
