'use strict'

// Keep raw platform errors for logs, but explain the known, non-retryable
// migration case to the user. Never silently create a new DSH session here.

function explainMainAgentError(error, context = {}) {
  const message = error && error.message ? String(error.message) : String(error)
  if (context.mainPlatformId === 'dsh' && context.resumeSessionId && /cwd does not match/i.test(message)) {
    const friendly = new Error('旧 DSH 会话是在迁移前的项目目录创建的，DSH 拒绝在不同目录恢复（session cwd does not match）。原对话记录仍然保留；请新建对话继续，AgentHub 不会把旧会话静默改绑到新目录。')
    friendly.code = 'DSH_RESUME_CWD_MISMATCH'
    friendly.cause = error
    return friendly
  }
  return error instanceof Error ? error : new Error(message)
}

module.exports = { explainMainAgentError }
