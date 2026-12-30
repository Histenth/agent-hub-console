'use strict'

const path = require('node:path')
const { DshAcpClient } = require('./dsh-acp-client.cjs')

// One task owns one ACP connection and one fresh session. The worker has no
// approval UI. Never grant a tool permission on behalf of the main agent.
async function runDshTask({ cwd, text, timeoutMs = 120000, signal, onDispatched, onRunning, modelSelection, createClient = opts => new DshAcpClient(opts) }) {
  if (!cwd || !path.isAbsolute(cwd)) throw new Error('DSH 需要绝对项目路径')
  if (!text?.trim()) throw new Error('DSH 任务不能为空')
  const started = Date.now()
  const budget = Math.max(1, Math.min(300000, Number(timeoutMs) || 120000))
  const client = createClient({
    acpPatch: path.join(__dirname, 'dsh-acp-account.patch.yml'),
    env: {
      AGENTHUB_WORKER_PLATFORMS: '', AGENTHUB_WORKBUDDY_WORKER: '0',
      AGENTHUB_MAIN_PLATFORM: '', AGENTHUB_WORKER_ONLY: '1',
      AGENTHUB_CONVERSATION_ID: '', AGENTHUB_ACTIVITY_DIR: '',
    },
    onPermissionRequest: params => params?.options?.find(option => option?.kind === 'reject_once')?.optionId ?? null,
    closeTimeoutMs: 1500,
  })
  let sessionId = null
  let prompting = false
  let runningReported = false
  let exitError = null
  const chunks = []
  let interrupt
  const interrupted = new Promise((_, reject) => { interrupt = reject })
  const abort = () => interrupt(Object.assign(new Error('DSH 任务已取消'), { code: 'ACP_CANCELLED' }))
  const timer = setTimeout(() => interrupt(Object.assign(new Error('DSH 任务超时（' + budget + 'ms）'), { code: 'ACP_TIMEOUT' })), budget)
  const onExit = ({ code, signal }) => {
    exitError = new Error('DSH ACP 进程退出（code=' + code + ', signal=' + signal + '）')
    interrupt(exitError)
  }
  const onUpdate = event => {
    if (!prompting || event.sessionId !== sessionId) return
    if (!runningReported) {
      runningReported = true
      if (typeof onRunning === 'function') { try { onRunning({ sessionId }) } catch {} }
    }
    // Text before a tool call is a progress report, not its final result.
    if (event.sessionUpdate === 'tool_call') chunks.length = 0
    if (event.sessionUpdate === 'agent_message_chunk' && event.text) chunks.push(event.text)
  }
  client.on('update', onUpdate)
  client.on('exit', onExit)
  client.on('error', interrupt)
  signal?.addEventListener('abort', abort, { once: true })
  // Race each stage separately. An abandoned initialize/newSession must never
  // continue to send a prompt after cancellation.
  const stage = action => {
    if (signal?.aborted) abort()
    if (signal?.aborted || exitError) return interrupted
    return Promise.race([interrupted, action()])
  }
  try {
    await stage(() => client.start())
    await stage(() => client.initialize())
    const session = await stage(() => client.newSession({ cwd, mcpServers: [] }))
    sessionId = session?.sessionId
    if (!sessionId) throw new Error('DSH 未返回会话 ID')
    let configOptions = Array.isArray(session && session.configOptions) ? session.configOptions : []
    const applyConfig = async (configId, value) => {
      const option = configOptions.find(item => item && item.id === configId)
      if (!option) throw new Error('当前 DSH 会话没有配置项：' + configId)
      if (String(option.currentValue || '') === String(value)) return
      const changed = await stage(() => client.setConfigOption({ sessionId, configId, value: String(value) }))
      if (changed && Array.isArray(changed.configOptions)) configOptions = changed.configOptions
    }
    if (modelSelection && modelSelection.model) await applyConfig('model', modelSelection.model)
    if (modelSelection && modelSelection.effort) await applyConfig('reasoning_effort', modelSelection.effort)
    const result = await stage(() => {
      prompting = true
      if (typeof onDispatched === 'function') { try { onDispatched({ sessionId }) } catch {} }
      return client.prompt({ sessionId, text, timeoutMs: budget })
    })
    if (result?.stopReason !== 'end_turn') throw new Error('DSH 未正常完成任务（' + (result?.stopReason || '缺少停止原因') + '）')
    const answer = chunks.join('').trim()
    if (!answer) throw new Error('DSH 已完成但没有返回助手文本')
    if (exitError) throw exitError
    return { sessionId, text: answer, durationMs: Date.now() - started }
  } catch (error) {
    if (prompting && !client.closed) {
      // ACP cancel is a notification. Do not block teardown waiting for it.
      try { Promise.resolve(client.cancel(sessionId)).catch(() => {}) } catch {}
    }
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
      sessionId, durationMs: Date.now() - started,
      uncertain: prompting && (Boolean(exitError) || ['ACP_CANCELLED', 'ACP_TIMEOUT', 'ACP_PROCESS_EXITED', 'ACP_STDIN_ERROR'].includes(error?.code)),
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    client.off('update', onUpdate)
    client.off('exit', onExit)
    client.off('error', interrupt)
    if (sessionId && !client.closed) {
      try { await client.closeSession(sessionId, 1200) } catch {}
    }
    // Ends only this child's stdin. The ACP client kills that child on a
    // bounded grace period if EOF did not suffice.
    await client.close()
  }
}

module.exports = { runDshTask }
