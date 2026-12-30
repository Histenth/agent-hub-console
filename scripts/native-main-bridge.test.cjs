'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ConversationStore } = require('../src/electron/conversation-store.cjs')
const {
  resolveNativeMainContext, buildNativeMainPreamble, ensureWorkBuddyMcpConfig, ensureNativeCliWrappers,
} = require('../src/electron/native-main-bridge.cjs')

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-native-bridge-'))
  const userData = path.join(root, 'user-data')
  const hubRoot = path.join(root, 'hub')
  fs.mkdirSync(path.join(hubRoot, '协作', 'bus', 'projects'), { recursive: true })
  const store = new ConversationStore(path.join(userData, 'conversations.json'))
  return { root, userData, hubRoot, store }
}

test('resolves the AgentHub conversation, project and live workers from the selected WorkBuddy chat', async () => {
  const f = fixture()
  try {
    const projectRoot = path.join(f.hubRoot, '协作', 'bus', 'projects', 'demo-project')
    const conversation = f.store.create({ projectId: 'demo-project', group: { mainPlatformId: 'workbuddy', workerPlatformIds: ['codex', 'dsh', 'doubao'] } })
    f.store.setMainSessionId(conversation.id, 'native-wb-1')
    const context = await resolveNativeMainContext('workbuddy', {
      userData: f.userData, hubRoot: f.hubRoot, waitMs: 0, port: 9333,
      readNativeConversation: async () => ({ sessionId: 'native-wb-1' }),
      listProjectsImpl: () => ({ projects: [{ id: 'demo-project', root: projectRoot }] }),
    })
    assert.equal(context.conversationId, conversation.id)
    assert.equal(context.platformId, 'workbuddy')
    assert.equal(context.nativeSessionId, 'native-wb-1')
    assert.equal(context.projectRoot, projectRoot)
    assert.deepEqual(context.workerPlatforms, ['codex', 'dsh', 'doubao'])
    assert.equal(context.activityDir, path.join(f.userData, 'activity'))
    f.store.updateWorkers(conversation.id, ['dsh'])
    const updated = await resolveNativeMainContext('workbuddy', {
      userData: f.userData, hubRoot: f.hubRoot, waitMs: 0,
      readNativeConversation: async () => ({ sessionId: 'native-wb-1' }),
      listProjectsImpl: () => ({ projects: [{ id: 'demo-project', root: projectRoot }] }),
    })
    assert.deepEqual(updated.workerPlatforms, ['dsh'])
    await assert.rejects(() => resolveNativeMainContext('workbuddy', {
      userData: f.userData, hubRoot: f.hubRoot, waitMs: 0,
      readNativeConversation: async () => ({ sessionId: 'native-not-bound' }),
      listProjectsImpl: () => ({ projects: [{ id: 'demo-project', root: projectRoot }] }),
    }), /没有绑定到 AgentHub 主对话/)
    f.store.update(conversation.id, { archived: true })
    await assert.rejects(() => resolveNativeMainContext('workbuddy', {
      userData: f.userData, hubRoot: f.hubRoot, waitMs: 0,
      readNativeConversation: async () => ({ sessionId: 'native-wb-1' }),
      listProjectsImpl: () => ({ projects: [{ id: 'demo-project', root: projectRoot }] }),
    }), /没有绑定到 AgentHub 主对话/)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('resolves Doubao native chats with their own worker selection', async () => {
  const f = fixture()
  try {
    const projectRoot = path.join(f.hubRoot, '协作', 'bus', 'projects', 'demo-project')
    const conversation = f.store.create({ projectId: 'demo-project', group: { mainPlatformId: 'doubao', workerPlatformIds: ['workbuddy', 'codex', 'dsh', 'doubao'] } })
    f.store.setMainSessionId(conversation.id, '38462517251954690')
    const context = await resolveNativeMainContext('doubao', {
      userData: f.userData, hubRoot: f.hubRoot, waitMs: 0, port: 9334,
      readNativeConversation: async () => ({ sessionId: '38462517251954690' }),
      listProjectsImpl: () => ({ projects: [{ id: 'demo-project', root: projectRoot }] }),
    })
    assert.equal(context.platformId, 'doubao')
    assert.equal(context.mainPlatformId, 'doubao')
    assert.deepEqual(context.workerPlatforms, ['workbuddy', 'codex', 'dsh'])
    assert.equal(context.projectRoot, projectRoot)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('WorkBuddy MCP provisioning merges with existing servers and preserves unrelated fields', () => {
  const f = fixture()
  try {
    const configDir = path.join(f.root, 'workbuddy-config')
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(path.join(configDir, 'mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'other-exe', args: ['x'] } }, customTop: 'keep' }, null, 2) + '\n')
    const result = ensureWorkBuddyMcpConfig({
      workBuddyConfigDir: configDir, userData: f.userData, hubRoot: f.hubRoot,
      executablePath: 'C:/AgentHub/DeepSeek Harness.exe', scriptDir: 'C:/AgentHub/src/electron',
    })
    assert.equal(result.skipped, undefined)
    const written = JSON.parse(fs.readFileSync(path.join(configDir, 'mcp.json'), 'utf8'))
    assert.equal(written.customTop, 'keep')
    assert.equal(written.mcpServers.other.command, 'other-exe')
    assert.equal(written.mcpServers.agenthub.command, path.resolve('C:/AgentHub/DeepSeek Harness.exe'))
    assert.deepEqual(written.mcpServers.agenthub.args, [path.join(path.resolve('C:/AgentHub/src/electron'), 'native-main-mcp.cjs')])
    assert.equal(written.mcpServers.agenthub.env.ELECTRON_RUN_AS_NODE, '1')
    assert.equal(written.mcpServers.agenthub.env.AGENTHUB_NATIVE_MAIN, 'workbuddy')
    assert.equal(written.mcpServers.agenthub.env.AGENTHUB_NATIVE_PORT, '9333')
    assert.equal(written.mcpServers.agenthub.env.AGENTHUB_HOME, f.hubRoot)
    assert.equal(written.mcpServers.agenthub.env.AGENTHUB_USER_DATA, f.userData)
    assert.equal(written.mcpServers.agenthub.env.AGENTHUB_ORCHESTRATION_DIR, path.join(f.userData, 'orchestration'))
    assert.equal(written.mcpServers.agenthub.env.AGENTHUB_PROJECT_DIR, '')
    const second = ensureWorkBuddyMcpConfig({
      workBuddyConfigDir: configDir, userData: f.userData, hubRoot: f.hubRoot,
      executablePath: 'C:/AgentHub/DeepSeek Harness.exe', scriptDir: 'C:/AgentHub/src/electron',
    })
    assert.equal(second.updated, false)
    fs.writeFileSync(path.join(configDir, 'mcp.json'), '{not valid json')
    assert.throws(() => ensureWorkBuddyMcpConfig({ workBuddyConfigDir: configDir, userData: f.userData, hubRoot: f.hubRoot, executablePath: 'C:/AgentHub/DeepSeek Harness.exe', scriptDir: 'C:/AgentHub/src/electron' }), /JSON/)
    assert.equal(fs.readFileSync(path.join(configDir, 'mcp.json'), 'utf8'), '{not valid json')
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('CLI wrappers are generated for both native platforms with isolated context env', () => {
  const f = fixture()
  try {
    const binDir = path.join(f.root, 'bin')
    const paths = ensureNativeCliWrappers({ binDir, userData: f.userData, hubRoot: f.hubRoot, executablePath: 'C:/AgentHub/DeepSeek Harness.exe', scriptDir: 'C:/AgentHub/src/electron' })
    assert.equal(paths.doubao, path.join(binDir, 'agenthub-doubao.cmd'))
    assert.equal(paths.workbuddy, path.join(binDir, 'agenthub-workbuddy.cmd'))
    const doubao = fs.readFileSync(paths.doubao, 'utf8')
    assert.match(doubao, /ELECTRON_RUN_AS_NODE=1/)
    assert.match(doubao, /AGENTHUB_NATIVE_MAIN=doubao/)
    assert.match(doubao, /AGENTHUB_NATIVE_PORT=9334/)
    assert.match(doubao, /AGENTHUB_PROJECT_DIR=/)
    assert.match(doubao, /native-main-cli\.cjs/)
    assert.match(fs.readFileSync(paths.workbuddy, 'utf8'), /AGENTHUB_NATIVE_PORT=9333/)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('native main preambles expose only the conversation workers and the right bridge', () => {
  const wb = buildNativeMainPreamble({ platformId: 'workbuddy', conversationId: 'conv-wb', cwd: 'C:/project', workerPlatforms: ['codex', 'dsh', 'doubao', 'workbuddy'] })
  assert.match(wb, /AgentHub 主 Agent 上下文/)
  assert.match(wb, /AgentHub 对话 conv-wb/)
  assert.match(wb, /项目目录：C:\/project/)
  assert.match(wb, /agenthub_worker/)
  assert.match(wb, /不等待最终答复/)
  assert.doesNotMatch(wb, /codex_send|dsh_send|doubao_send|workbuddy_send/)
  assert.doesNotMatch(wb, /agenthub-doubao\.cmd/)
  const db = buildNativeMainPreamble({ platformId: 'doubao', conversationId: 'conv-db', cwd: 'C:/project', workerPlatforms: ['codex', 'workbuddy', 'dsh', 'doubao'], cliPath: 'C:/Users/me/.agenthub/bin/agenthub-doubao.cmd' })
  assert.match(db, /agenthub-doubao\.cmd" worker send codex/)
  assert.match(db, /agenthub-doubao\.cmd" worker send workbuddy/)
  assert.match(db, /只确认目标平台原生会话接收/)
  assert.match(db, /agenthub-doubao\.cmd" quota/)
  assert.match(db, /--text-file/)
  assert.doesNotMatch(db, /worker send doubao/)
  const none = buildNativeMainPreamble({ platformId: 'workbuddy', conversationId: 'conv-zero', cwd: 'C:/project', workerPlatforms: [] })
  assert.match(none, /没有启用任何子 Agent/)
  assert.doesNotMatch(none, /_send/)
})

test('native main bridge passes the loopback confirmation channel to WorkBuddy MCP and CLI children', () => {
  const f = fixture()
  try {
    const configDir = path.join(f.root, 'workbuddy-config')
    fs.mkdirSync(configDir, { recursive: true })
    const userConfirmation = { url: 'http://127.0.0.1:4567/confirm', token: 'loopback-test-token' }
    ensureWorkBuddyMcpConfig({ workBuddyConfigDir: configDir, userData: f.userData, hubRoot: f.hubRoot, executablePath: 'C:/AgentHub/DeepSeek Harness.exe', scriptDir: 'C:/AgentHub/src/electron', userConfirmation })
    const written = JSON.parse(fs.readFileSync(path.join(configDir, 'mcp.json'), 'utf8'))
    assert.equal(written.mcpServers.agenthub.env.AGENTHUB_USER_CONFIRM_URL, userConfirmation.url)
    assert.equal(written.mcpServers.agenthub.env.AGENTHUB_USER_CONFIRM_TOKEN, userConfirmation.token)
    const paths = ensureNativeCliWrappers({ binDir: path.join(f.root, 'bin'), userData: f.userData, hubRoot: f.hubRoot, executablePath: 'C:/AgentHub/DeepSeek Harness.exe', scriptDir: 'C:/AgentHub/src/electron', userConfirmation })
    const doubao = fs.readFileSync(paths.doubao, 'utf8')
    assert.match(doubao, /AGENTHUB_USER_CONFIRM_URL=http:\/\/127\.0\.0\.1:4567\/confirm/)
    assert.match(doubao, /AGENTHUB_USER_CONFIRM_TOKEN=loopback-test-token/)
    assert.ok(doubao.includes('set "AGENTHUB_ORCHESTRATION_DIR=' + path.join(f.userData, 'orchestration') + '"'))
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})
