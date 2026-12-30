'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8') }

test('the confirmation broker is wired through Electron, preload, renderer and MCP environment', () => {
  const main = read('src/electron/main.cjs')
  const preload = read('src/electron/preload.cjs')
  const workbench = read('src/desktop/src/components/MvpWorkbench.tsx')
  const server = read('src/electron/mcp-workbuddy-server.cjs')
  const shared = read('src/shared/desktop.ts')
  assert.match(main, /startUserConfirmationServer\(userConfirmationBroker\)/)
  assert.match(main, /ipcMain\.handle\('desktop:user-confirmation-resolve'/)
  assert.match(main, /AGENTHUB_USER_CONFIRM_URL|userConfirmation: userConfirmationServer/)
  assert.match(preload, /onUserConfirmationRequest: \(listener\) => subscribe\('desktop:user-confirmation-request'/)
  assert.match(workbench, /onUserConfirmationRequest\(request =>/)
  assert.match(workbench, /确认执行/)
  assert.match(server, /askUserConfirmation/)
  assert.match(server, /用户没有在 AgentHub 界面确认/)
  assert.match(shared, /onUserConfirmationRequest\(listener/)
})
