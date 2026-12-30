'use strict'

// Command-line bridge used by Doubao's local-computer terminal (and available
// as a diagnostic fallback for WorkBuddy). It resolves the currently selected
// native chat to its bound AgentHub conversation, then reuses the same MCP
// dispatch implementation as DSH/Codex main sessions.

const fs = require('node:fs')
const path = require('node:path')
const { WorkBuddyMcpServer } = require('./mcp-workbuddy-server.cjs')
const { resolveNativeMainContext, KNOWN_WORKERS } = require('./native-main-bridge.cjs')

const platformId = process.env.AGENTHUB_NATIVE_MAIN === 'workbuddy' ? 'workbuddy' : 'doubao'
const nativePort = Number(process.env.AGENTHUB_NATIVE_PORT) || (platformId === 'workbuddy' ? 9333 : 9334)

function usage() {
  return [
    '用法：',
    '  agenthub-' + platformId + '.cmd status',
    '  agenthub-' + platformId + '.cmd quota [dsh|codex|workbuddy|doubao]',
    '  agenthub-' + platformId + '.cmd worker send <dsh|codex|workbuddy|doubao> "<完整任务>" [--confirm-retry]',
    '  agenthub-' + platformId + '.cmd worker send <平台> --text-file "<UTF-8 任务文件>"',
    '  agenthub-' + platformId + '.cmd worker status [--dispatch <id>] [--goal <id>]',
    '  agenthub-' + platformId + '.cmd worker reply <dispatchId> "<答复>"',
    '  agenthub-' + platformId + '.cmd worker cancel <dispatchId>',
    '  agenthub-' + platformId + '.cmd goal status',
    '  agenthub-' + platformId + '.cmd archive list [--platform p] [--project p] [--limit n]',
    '  agenthub-' + platformId + '.cmd archive search "<关键词>" [--platform p] [--no-transcript]',
    '  agenthub-' + platformId + '.cmd archive read <platform> <sessionId>',
    '  （旧 send 命令保留为 worker send 的兼容别名；它只确认接收，不等待最终答复。）',
    '',
    '命令会根据当前选中的原生会话自动定位 AgentHub 主对话、项目目录和已启用子 Agent。',
  ].join('\n')
}

function parseSendArgs(args) {
  const target = String(args[0] || '').toLowerCase()
  if (!['dsh', 'codex', 'workbuddy', 'doubao'].includes(target)) throw new Error('send 的第一个参数必须是子 Agent 平台：dsh、codex、workbuddy 或 doubao')
  let textFile = null
  let useStdin = false
  let timeoutMs = null
  let quotaAcknowledged = false
  let confirmRetry = false
  const words = []
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index]
    if (token === '--text-file') { textFile = args[++index]; if (!textFile) throw new Error('--text-file 后面需要文件路径') }
    else if (token === '--stdin') useStdin = true
    else if (token === '--timeout-ms') { timeoutMs = Number(args[++index]); if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) throw new Error('--timeout-ms 需要大于等于 1000 的毫秒数') }
    else if (token === '--quota-ack') quotaAcknowledged = true
    else if (token === '--confirm-retry') confirmRetry = true
    else words.push(token)
  }
  let text = words.join(' ').trim()
  if (textFile) text = fs.readFileSync(path.resolve(textFile), 'utf8').trim()
  if (useStdin) {
    const chunks = []
    const buffer = Buffer.alloc(65536)
    for (;;) {
      let count = 0
      try { count = fs.readSync(0, buffer, 0, buffer.length, null) } catch (error) { if (error && error.code === 'EAGAIN') continue; throw error }
      if (!count) break
      chunks.push(Buffer.from(buffer.subarray(0, count)))
    }
    text = Buffer.concat(chunks).toString('utf8').trim()
  }
  if (!text) throw new Error('任务文本不能为空；可以直接传入，或使用 --text-file / --stdin')
  return { target, args: { text, ...(timeoutMs ? { timeoutMs } : {}), ...(quotaAcknowledged ? { quotaAcknowledged: true } : {}), ...(confirmRetry ? { confirmRetry: true } : {}) } }
}

async function main() {
  const argv = process.argv.slice(2)
  const command = String(argv[0] || 'status').toLowerCase()
  if (command === '--help' || command === '-h' || command === 'help') { process.stdout.write(usage() + '\n'); return }
  const context = await resolveNativeMainContext(platformId, { port: nativePort, waitMs: 3000 })
  const server = new WorkBuddyMcpServer({
    mainPlatformId: platformId,
    workerPlatforms: [],
    toolWorkerPlatforms: KNOWN_WORKERS,
    enabled: true,
    port: 9333,
    doubaoPort: 9334,
    activityDir: context.activityDir,
    conversationId: context.conversationId,
    projectRoot: context.projectRoot,
    skillLibrary: context.skillLibrary,
  })
  server.applyRuntimeContext(context)
  if (command === 'status') {
    process.stdout.write(JSON.stringify({ ok: true, platformId, nativeSessionId: context.nativeSessionId, conversationId: context.conversationId, title: context.title, projectId: context.projectId, projectRoot: context.projectRoot, workerPlatforms: context.workerPlatforms, usage: usage() }, null, 2) + '\n')
    return
  }
  if (command === 'quota') {
    const platform = argv[1] ? String(argv[1]).toLowerCase() : undefined
    const result = await server.callTool('agenthub_quota', { ...(platform ? { platformId: platform } : {}) }, Symbol('cli-quota'))
    process.stdout.write(String(result && result.content && result.content[0] && result.content[0].text || '') + '\n')
    if (result && result.isError) process.exitCode = 1
    return
  }
  if (command === 'send') {
    const parsed = parseSendArgs(argv.slice(1))
    const result = await server.callTool('agenthub_worker', { action: 'send', platformId: parsed.target, ...parsed.args }, Symbol('cli-send'))
    process.stdout.write(String(result && result.content && result.content[0] && result.content[0].text || '') + '\n')
    if (result && result.isError) process.exitCode = 1
    return
  }
  if (command === 'worker') {
    const action = String(argv[1] || 'status').toLowerCase()
    let args = {}
    if (action === 'send') {
      const parsed = parseSendArgs(argv.slice(2))
      args = { action: 'send', platformId: parsed.target, ...parsed.args }
    } else if (action === 'status') {
      args = { action: 'status' }
      for (let index = 2; index < argv.length; index += 1) {
        if (argv[index] === '--dispatch') args.dispatchId = argv[++index]
        else if (argv[index] === '--goal') args.goalId = argv[++index]
      }
    } else if (action === 'reply') {
      args = { action: 'reply', dispatchId: argv[2], text: argv.slice(3).join(' ') }
    } else if (action === 'cancel' || action === 'open-native') {
      args = { action, dispatchId: argv[2] }
    } else if (action === 'skills') {
      args = { action: 'skills' }
    } else throw new Error('未知 worker 动作：' + action)
    const result = await server.callTool('agenthub_worker', args, Symbol('cli-worker'))
    process.stdout.write(String(result && result.content && result.content[0] && result.content[0].text || '') + '\n')
    if (result && result.isError) process.exitCode = 1
    return
  }
  if (command === 'goal') {
    const action = String(argv[1] || 'status').toLowerCase()
    if (!['status', 'events', 'list'].includes(action)) throw new Error('未知 goal 动作：' + action)
    const result = await server.callTool('agenthub_goal', { action }, Symbol('cli-goal'))
    process.stdout.write(String(result && result.content && result.content[0] && result.content[0].text || '') + '\n')
    if (result && result.isError) process.exitCode = 1
    return
  }
  if (command === 'archive') {
    const action = String(argv[1] || 'list').toLowerCase()
    if (!['list', 'search', 'read'].includes(action)) throw new Error('未知 archive 动作：' + action)
    const args = { action }
    let start = 2
    if (action === 'search') { args.query = argv[2] || ''; start = 3 }
    else if (action === 'read') { args.platform = argv[2] || ''; args.sessionId = argv[3] || ''; start = 4 }
    for (let index = start; index < argv.length; index += 1) {
      const token = argv[index]
      if (token === '--platform') args.platform = argv[++index]
      else if (token === '--project') args.project = argv[++index]
      else if (token === '--limit') args.limit = Number(argv[++index])
      else if (token === '--max-chars') args.maxChars = Number(argv[++index])
      else if (token === '--no-transcript') args.includeTranscript = false
    }
    const result = await server.callTool('agenthub_archive', args, Symbol('cli-archive'))
    process.stdout.write(String(result && result.content && result.content[0] && result.content[0].text || '') + '\n')
    if (result && result.isError) process.exitCode = 1
    return
  }
  throw new Error('未知命令：' + command + '\n' + usage())
}

main().catch(error => {
  process.stdout.write('ERROR: ' + (error && error.message ? error.message : String(error)) + '\n')
  process.exitCode = 1
})
