'use strict'

// WorkBuddy starts this process from its own MCP Hub configuration. One
// long-lived process serves every WorkBuddy chat, so it advertises the union
// of AgentHub tools and resolves the currently selected native chat (and its
// bound AgentHub conversation) on every tool call.

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { WorkBuddyMcpServer } = require('./mcp-workbuddy-server.cjs')
const { resolveNativeMainContext, KNOWN_WORKERS } = require('./native-main-bridge.cjs')

const platformId = process.env.AGENTHUB_NATIVE_MAIN === 'doubao' ? 'doubao' : 'workbuddy'
const nativePort = Number(process.env.AGENTHUB_NATIVE_PORT) || (platformId === 'doubao' ? 9334 : 9333)
function log(message) {
  try {
    const userData = process.env.AGENTHUB_USER_DATA || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'AgentHub Console')
    const dir = path.join(userData, 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'native-main-mcp.log'), new Date().toISOString() + ' [' + platformId + '] ' + message + '\n')
  } catch {}
}

const server = new WorkBuddyMcpServer({
  mainPlatformId: platformId,
  workerPlatforms: [],
  toolWorkerPlatforms: KNOWN_WORKERS,
  enabled: true,
  port: 9333,
  doubaoPort: 9334,
  contextResolver: async () => {
    const context = await resolveNativeMainContext(platformId, { port: nativePort, waitMs: 3000 })
    log('context ' + context.conversationId + ' workers=' + context.workerPlatforms.join(','))
    return context
  },
})
console.log = (...args) => console.error(...args)
log('started pid=' + process.pid)
const reader = server.attach(process.stdin, process.stdout)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, () => { log('signal ' + signal); reader.close(); process.stdin.destroy() })
}
