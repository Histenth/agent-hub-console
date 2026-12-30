import type { PlatformInfo, ProjectParticipant } from '../../../shared/types'
import { findPlatform } from './platform'

/** Server-side markdown tables can contain an empty row; hide those in the UI. */
export function meaningfulParticipants(participants: ProjectParticipant[]): ProjectParticipant[] {
  return participants.filter(
    (participant) =>
      participant.platform.trim() || participant.role.trim() || participant.scope.trim(),
  )
}

export function participantDisplayName(
  participant: ProjectParticipant,
  platforms: PlatformInfo[] | null,
): string {
  const known = findPlatform(platforms, participant.platform)
  return known?.name ?? (participant.platform.trim() || '未命名参与方')
}
