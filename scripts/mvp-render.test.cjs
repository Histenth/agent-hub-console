'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')

// Render the same TSX used in Electron with no browser or live desktop bridge.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-mvp-render-'))
const output = path.join(dir, 'render.cjs')
test.after(() => fs.rmSync(dir, { recursive: true, force: true }))
const bundle = buildSync({
  write: false,
  stdin: {
    resolveDir: path.resolve(__dirname, '../src/desktop/src'),
    loader: 'tsx',
    contents: `
      import { renderToStaticMarkup } from 'react-dom/server'
      import { AssistantMarkdown, ProjectDescription } from './components/AssistantMarkdown'
      import { AgentRoles, AgentIdentity } from './components/AgentRoles'
      import { GoalPlanView, GoalAlertView, MvpGoalPlan } from './components/MvpGoalPlan'
      import { compactTaskTitle as clipTaskTitle, filterGoalPlan as filterPlan, goalPlanProgress as planProgress, GOAL_NODE_TITLE_MAX as nodeTitleMax, GOAL_TODO_TITLE_MAX as todoTitleMax, taskRecordGroups as taskRecords } from './task-flow-model'
      export { rolesFromConfig, matchesSavedRoles, effectiveWorkers, quotaMeters, quotaStatusText, estimateTaskProgress, conversationTimeLabel, filterSidebarProjects } from './mvp-helpers'
      export const identity = props => renderToStaticMarkup(<AgentIdentity {...props} />)
      export const markdown = text => renderToStaticMarkup(<AssistantMarkdown text={text} />)
      export const description = (text, compact) => renderToStaticMarkup(<ProjectDescription text={text} compact={compact} />)
      export const roles = props => renderToStaticMarkup(<AgentRoles {...props} />)
      export const goalPlan = props => renderToStaticMarkup(<GoalPlanView {...props} />)
      export const goalAlert = props => renderToStaticMarkup(<GoalAlertView {...props} />)
      export const goalPanel = props => renderToStaticMarkup(<MvpGoalPlan {...props} />)
      export const filterGoalPlan = filterPlan
      export const goalPlanProgress = planProgress
      export const taskRecordGroups = taskRecords
      export const compactTaskTitle = clipTaskTitle
      export const goalTitleLimits = { node: nodeTitleMax, todo: todoTitleMax }
    `,
  },
  outfile: output, platform: 'node', format: 'cjs', jsx: 'automatic', bundle: true,
  define: { 'process.env.NODE_ENV': '"production"' },
})
fs.writeFileSync(output, bundle.outputFiles[0].contents)
const { markdown, description, roles, identity, goalPlan, goalAlert, goalPanel, filterGoalPlan, goalPlanProgress, taskRecordGroups, compactTaskTitle, goalTitleLimits, rolesFromConfig, matchesSavedRoles, effectiveWorkers, quotaMeters, quotaStatusText, estimateTaskProgress, conversationTimeLabel, filterSidebarProjects } = require(output)

test('quota meters give every known quota value one visual grammar', () => {
  const codex = { platformId: 'codex', mode: 'auto', kind: 'windows', unit: '%', credits: null, remaining: 88, total: null, remainingPercent: 88, windows: [
    { id: 'primary', label: '5 小时窗口', usedPercent: 4, remainingPercent: 96, resetsAt: null, durationMins: 300 },
    { id: 'secondary', label: '周窗口', usedPercent: 12, remainingPercent: 88, resetsAt: null, durationMins: 10080 },
  ], status: 'ok', summary: '' }
  const windows = quotaMeters(codex)
  assert.equal(windows.length, 2)
  assert.deepEqual(windows.map(meter => meter.valueLabel), ['96%', '88%'])
  assert.deepEqual(windows.map(meter => meter.percent), [96, 88])
  assert.deepEqual(quotaMeters(codex, true).map(meter => meter.label), ['5 小时', '周'])
  const credits = quotaMeters({ platformId: 'workbuddy', mode: 'auto', kind: 'credits', unit: '积分', credits: 4773.53, remaining: 4773.53, total: null, remainingPercent: null, windows: [], status: 'ok', summary: '' })
  assert.equal(credits.length, 1)
  assert.equal(credits[0].qualitative, true)
  assert.equal(credits[0].percent, 100)
  assert.match(credits[0].valueLabel, /4,773\.53/)
  assert.match(credits[0].title, /未提供总额/)
  const manual = quotaMeters({ platformId: 'workbuddy', mode: 'manual', kind: 'manual', unit: '积分', credits: null, remaining: 150, total: 1000, remainingPercent: 15, windows: [], status: 'low', summary: '' })
  assert.equal(manual[0].percent, 15)
  assert.equal(manual[0].label, '剩余')
  assert.equal(manual[0].valueLabel, '15%')
  assert.deepEqual(quotaMeters({ platformId: 'dsh', mode: 'unknown', kind: 'unknown', credits: null, remaining: null, total: null, remainingPercent: null, windows: [], status: 'unknown', summary: '未知' }), [])
})

test('large task sets keep the same weighted estimate and bounded scroll regions', () => {
  const tasks = [
    ...Array.from({ length: 30 }, (_, index) => ({ id: 'done-' + index, status: 'done' })),
    ...Array.from({ length: 20 }, (_, index) => ({ id: 'review-' + index, status: 'review' })),
    ...Array.from({ length: 10 }, (_, index) => ({ id: 'doing-' + index, status: 'doing' })),
    ...Array.from({ length: 40 }, (_, index) => ({ id: 'open-' + index, status: 'open' })),
  ]
  const { progress, counts } = estimateTaskProgress(tasks)
  assert.equal(tasks.length, 100)
  assert.equal(progress, 51)
  assert.equal(counts.get('done'), 30)
  assert.equal(counts.get('review'), 20)
  assert.equal(counts.get('doing'), 10)
  assert.equal(counts.get('open'), 40)
  assert.equal(estimateTaskProgress([]).progress, 0)
  const css = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/mvp-workbench.css'), 'utf8')
  assert.match(css, /\.mvp-shell \.mvp-task-list\s*\{[^}]*max-height:\s*310px;[^}]*overflow-y:\s*auto/)
  assert.match(css, /\.mvp-shell \.mvp-compact-quota-list\s*\{[^}]*max-height:\s*322px;[^}]*overflow-y:\s*auto/)
  assert.match(css, /\.mvp-project-tree\s*\{[^}]*overflow-y:\s*auto/)
})

test('superseded task progress requires a validated continuation closure', () => {
  assert.equal(estimateTaskProgress([{ id: 'old', status: 'superseded' }]).progress, 0)
  const closed = { id: 'old', status: 'superseded', closure: { resolution: 'superseded_by_continuation', resolvedBy: 'T-2' } }
  assert.equal(estimateTaskProgress([closed]).progress, 100)
})

test('sidebar timestamps are compact and project search keeps title matches and conversation matches together', () => {
  const now = new Date(2026, 11, 28, 23, 30, 0).getTime()
  assert.equal(conversationTimeLabel(new Date(now - 30 * 1000).toISOString(), now), '刚刚')
  assert.equal(conversationTimeLabel(new Date(now - 40 * 60 * 1000).toISOString(), now), '40分钟前')
  assert.equal(conversationTimeLabel(new Date(now - 3 * 60 * 60 * 1000).toISOString(), now), '3小时前')
  assert.equal(conversationTimeLabel(new Date(2026, 11, 27, 12, 0, 0).toISOString(), now), '昨天')
  assert.equal(conversationTimeLabel(new Date(2026, 11, 20, 12, 0, 0).toISOString(), now), '12月20日')
  assert.equal(conversationTimeLabel(new Date(2025, 11, 31, 12, 0, 0).toISOString(), now), '2025/12/31')
  assert.equal(conversationTimeLabel(null, now), '')
  const projects = [
    { id: 'p1', title: '多 AI 协作办公 / AgentHub Console' },
    { id: 'p2', title: '测试项目' },
  ]
  const conversations = new Map([
    ['p1', [
      { id: 'c1', title: '豆包主会话验收' },
      { id: 'c2', title: '修复工作台侧栏' },
    ]],
    ['p2', [{ id: 'c3', title: '另一个项目' }]],
  ])
  assert.deepEqual(filterSidebarProjects(projects, conversations, '').map(item => item.project.id), ['p1', 'p2'])
  const byProject = filterSidebarProjects(projects, conversations, 'AgentHub')
  assert.deepEqual(byProject.map(item => item.project.id), ['p1'])
  assert.deepEqual(byProject[0].conversations.map(item => item.id), ['c1', 'c2'])
  const byConversation = filterSidebarProjects(projects, conversations, '侧栏')
  assert.deepEqual(byConversation.map(item => item.project.id), ['p1'])
  assert.deepEqual(byConversation[0].conversations.map(item => item.id), ['c2'])
  assert.deepEqual(filterSidebarProjects(projects, conversations, '没有这个'), [])
  const css = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/mvp-workbench.css'), 'utf8')
  assert.match(css, /\.mvp-shell \.mvp-topbar\s*\{[^}]*flex:\s*0 0 46px;[^}]*margin:\s*0;[^}]*border-radius:\s*0;/)
  assert.match(css, /\.mvp-shell \.mvp-project-config-grid\s*\{[^}]*align-items:\s*stretch;/)
  assert.match(css, /\.mvp-shell \.mvp-conversation-open span\s*\{[^}]*text-overflow:\s*ellipsis;/) 
  assert.match(css, /\.mvp-shell \.mvp-conversation-open span\s*\{[^}]*white-space:\s*nowrap;/) 
  assert.match(css, /\.mvp-shell \.mvp-conversation-time\s*\{/)
  const main = fs.readFileSync(path.resolve(__dirname, '../src/electron/main.cjs'), 'utf8')
  assert.match(main, /titleBarOverlay: \{[^}]*color: '#00000000'/)
})

test('a native-only main platform clears and disables AgentHub worker dispatch in the role matrix', () => {
  const platforms = [
    { platformId: 'workbuddy', installed: true, roleCapabilities: { main: true, worker: true, dispatch: false } },
    { platformId: 'codex', installed: true, roleCapabilities: { main: true, worker: true, dispatch: true } },
  ]
  const html = roles({ platforms, draft: { main: 'workbuddy', workers: ['codex'] } })
  const inputs = [...html.matchAll(/<input [^>]+>/g)].map(match => match[0])
  const codexWorker = inputs.find(tag => tag.includes('aria-label="Codex 子 Agent"'))
  assert.match(codexWorker, /disabled/)
  assert.doesNotMatch(codexWorker, /checked/)
  assert.match(html, /title="当前主 Agent 不通过 AgentHub 自动派发子 Agent"/)
})

test('platform identity uses the extracted real app icon and falls back only when it is missing', () => {
  const withIcon = identity({ id: 'codex', iconDataUrl: 'data:image/png;base64,AAAA' })
  assert.match(withIcon, /<img src="data:image\/png;base64,AAAA" alt="" draggable="false"\/>/)
  assert.match(withIcon, /class="agent-icon has-image"/)
  const fallback = identity({ id: 'dsh', iconDataUrl: null })
  assert.match(fallback, /class="agent-icon"/)
  assert.match(fallback, /<svg/)
  assert.doesNotMatch(fallback, /<img/)
})

test('assistant markdown renders structure while preserving code literals and unclosed streaming fences', () => {
  const html = markdown('## 进展\n**已完成**\n- 测试 `x`\n- 交付\n  1. 复核\n\n> 跟进\n\n```ts\n**literal** <b> &\n```')
  assert.match(html, /<h4>进展<\/h4>/)
  assert.match(html, /<strong>已完成<\/strong>/)
  assert.match(html, /<ul>.*<code>x<\/code>.*<ol start="1">.*复核/)
  assert.match(html, /<blockquote><p>跟进/)
  assert.match(html, /<pre[^>]*><code>\*\*literal\*\* &lt;b&gt; &amp;/)
  assert.match(markdown('~~~js\nconst n = 4'), /<code>const n = 4<\/code>/)
})

test('untrusted HTML, links and fence info cannot introduce executable or remote content', () => {
  const html = markdown('**<img src=x onerror=alert(1)>** [恶意](javascript:alert(1))\n> <script>alert(1)</script>\n```<svg/onload=x>\n</code><iframe src="bad">')
  assert.doesNotMatch(html, /<(?:script|img|iframe|svg|a\b)|\shref=|<[^>]+\sonerror=/i)
  assert.match(html, /&lt;script&gt;/)
  assert.match(html, /&lt;img/)
  assert.match(html, /&lt;\/code&gt;&lt;iframe/)
})

test('pipe tables render headers, alignment, formatted cells and escaped pipes without eating adjacent text', () => {
  const html = markdown([
    '验收结果',
    '| **平台** | 任务 | 耗时 |',
    '| :--- | :---: | ---: |',
    '| DSH | **读\\|写** `a\\|b` | 4.3s |',
    'Codex | `x | y` | 2s',
    '下一段',
  ].join('\r\n'))
  assert.match(html, /<p>验收结果<\/p><div class="md-table-scroll"/)
  assert.match(html, /<thead><tr><th scope="col"[^>]*><strong>平台<\/strong>/)
  assert.match(html, /<tbody><tr><td style="text-align:left">DSH<\/td>/)
  assert.match(html, /<td style="text-align:center"><strong>读\|写<\/strong> <code>a\|b<\/code>/)
  assert.match(html, /<td style="text-align:right">4\.3s<\/td>/)
  assert.match(html, /<code>x \| y<\/code>/)
  assert.equal((html.match(/<td\b/g) || []).length, 6)
  assert.match(html, /<\/table><\/div><p>下一段<\/p>/)
  assert.doesNotMatch(html, /---/)
})

test('table rows respect the header width and keep empty cells in position', () => {
  const html = markdown('A | B | C\n---|---|---\n| 左 || 右 |\n| 短行 |\n1 | 2 | 3 | 多余\n- 后续列表')
  assert.match(html, />左<\/td><td[^>]*><\/td><td[^>]*>右<\/td>/)
  assert.match(html, />短行<\/td><td colSpan="2"><\/td>/i)
  assert.doesNotMatch(html, /多余/)
  assert.match(html, /<\/table><\/div><ul><li><p>后续列表/)
})

test('untrusted table headers and cells cannot create markup, links or executable attributes', () => {
  const html = markdown([
    '<img src=x onerror="run()"> | **A & B**',
    '--- | ---',
    '</td><script>alert(1)</script> | `<svg onload=run()>`',
    '[bad](javascript:run()) | **<iframe src=x>**',
  ].join('\n'))
  assert.match(html, /<table>/)
  assert.match(html, /&lt;img src=x onerror=&quot;run\(\)&quot;&gt;/)
  assert.match(html, /<strong>A &amp; B<\/strong>/)
  assert.match(html, /&lt;\/td&gt;&lt;script&gt;/)
  assert.match(html, /<code>&lt;svg onload=run\(\)&gt;<\/code>/)
  assert.doesNotMatch(html, /<(?:img|svg|script|iframe|a\b)|<[^>]+\s(?:onerror|onload|href|src)=/i)
})

test('wide tables retain every column inside a keyboard-accessible horizontal scroll region', () => {
  const cells = Array.from({ length: 24 }, (_, i) => '列' + (i + 1))
  const html = markdown([cells, cells.map(() => '---'), cells.map(c => c + '值')].map(row => row.join('|')).join('\n'))
  assert.match(html, /<div class="md-table-scroll"[^>]*role="region"[^>]*aria-label="[^"]+"[^>]*tabIndex="0"><table>/i)
  assert.equal((html.match(/<th\b/g) || []).length, 24)
  assert.equal((html.match(/<td\b/g) || []).length, 24)
  assert.match(html, />列24值<\/td>/)
  const css = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/mvp-workbench.css'), 'utf8')
  assert.match(css, /\.md-table-scroll\s*\{[^}]*overflow-x:\s*auto\b/)
})

test('fenced or malformed pipe tables stay literal, including a streaming fence without a closing line', () => {
  const source = '| 列 |\n|---|\n| **值** |'
  for (const fence of ['```', '~~~']) {
    const html = markdown(fence + 'md\n' + source + '\n' + fence + '\n' + source)
    assert.ok(html.includes('<code>' + source + '</code>'))
    assert.equal((html.match(/<table>/g) || []).length, 1)
    assert.match(html, /<strong>值<\/strong>/)
    assert.doesNotMatch(markdown(fence + '\n' + source), /<table>|<strong>/)
  }
  assert.doesNotMatch(markdown('A | B\n|---|\n\nA | B\n:-- | text\n\nA \\| B\n|---|'), /<table>/)
})

test('project settings, review and compact picker descriptions share safe inline markup', () => {
  const text = '**AgentHub Console** · `x < y` & [说明](https://invalid.test) <img src=x onerror=alert(1)>'
  const content = '<strong>AgentHub Console</strong> · <code>x &lt; y</code> &amp; 说明 &lt;img src=x onerror=alert(1)&gt;'
  assert.equal(description(text), '<p class="mvp-project-description">' + content + '</p>')
  assert.equal(description(text, true), '<small>' + content + '</small>')
  assert.equal(description('待补充项目目标。'), '')
  assert.equal(description(null, true), '')
})

test('main switch retains worker preferences, restores on switching back and never mutates saved roles', () => {
  const config = {
    currentGroupId: 'g',
    platformConnections: ['dsh', 'codex', 'workbuddy'].map(id => ({ id, platformId: id })),
    platformGroups: [{ id: 'g', name: 'one', mainConnectionId: 'dsh', workerConnectionIds: ['codex', 'workbuddy'] }],
  }
  const saved = rolesFromConfig(config)
  const draft = { ...saved, main: 'codex' }
  assert.deepEqual(effectiveWorkers(draft), ['workbuddy'])
  assert.equal(matchesSavedRoles(draft, saved), false)
  draft.workers = [...draft.workers, 'dsh']
  assert.deepEqual(effectiveWorkers(draft), ['workbuddy', 'dsh'])
  draft.main = 'dsh'
  assert.deepEqual(effectiveWorkers(draft), ['codex', 'workbuddy'])
  assert.equal(matchesSavedRoles(draft, saved), true)
  assert.deepEqual(saved, rolesFromConfig(config))
})

test('role matrix keeps every platform visible including unavailable and conflicting options', () => {
  const platforms = ['dsh', 'codex', 'workbuddy', 'doubao'].map(platformId => ({
    platformId, installed: platformId !== 'doubao',
    roleCapabilities: { main: ['codex', 'dsh'].includes(platformId), worker: true },
  }))
  const html = roles({ platforms, draft: { main: 'codex', workers: ['dsh', 'codex'] } })
  const inputs = [...html.matchAll(/<input [^>]+>/g)].map(match => match[0])
  const input = name => inputs.find(tag => tag.includes('aria-label="' + name + '"'))
  assert.equal(inputs.length, 8)
  assert.equal(inputs.filter(tag => tag.includes('checked')).length, 2)
  assert.match(input('Codex 主 Agent'), /checked/)
  assert.match(input('Codex 子 Agent'), /disabled/)
  assert.match(input('DSH 子 Agent'), /checked/)
  assert.match(input('DSH 子 Agent'), /aria-description="子任务使用独立会话，不继承上下文。可读写工作区，需临时授权的操作会被拒绝。"/)
  assert.match(html, /title="仅可作子 Agent"/)
  assert.match(html, /title="未安装"/)
  assert.match(input('WorkBuddy 主 Agent'), /disabled/)
  assert.match(input('豆包 子 Agent'), /disabled/)
  assert.doesNotMatch(html, />仅支持子角色</)
  assert.doesNotMatch(html, />已任主角色</)
  assert.doesNotMatch(html, />设为主角色</)
  assert.doesNotMatch(html, />已加入</)
})

test('conversation UI exposes prominent team editing, real model controls and file/image attachments', () => {
  const tsx = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/MvpConversationView.tsx'), 'utf8')
  const threads = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/MvpSubagentThreads.tsx'), 'utf8')
  const css = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/mvp-workbench.css'), 'utf8')
  assert.match(tsx, /className=\{"btn btn-sm mvp-team-button"/)
  assert.match(tsx, /团队与模型/, 'the team entry must name models explicitly')
  assert.match(tsx, /沿用平台/, 'the default model option must explain that it keeps the platform setting')
  assert.match(tsx, /平台原生记录/, 'the header must label the history entry as native platform history')
  assert.match(tsx, /onClick=\{openWorkerEditor\}/)
  assert.match(threads, /<MvpGoalPlan/)
  assert.match(threads, /renderTodoRecords/)
  assert.match(threads, /taskRecordGroups/)
  assert.match(tsx, /<GoalAlertView alert=\{snapshot\.alert\} \/>/)
  assert.equal(tsx.includes('<MvpGoalPlan'), false, 'node workflow belongs to the sub-agent pane')
  assert.equal(tsx.includes('MvpTaskStrip'), false, 'project task cards must not be mixed into a conversation')
  assert.equal(tsx.includes('MvpTaskDetailsDialog'), false, 'task details are inline, not a project ledger modal')
  assert.equal(tsx.includes('getProjectTasks'), false, 'conversation task progress must not read project tasks')
  assert.equal(tsx.includes('showTaskDetails'), false)
  assert.match(tsx, /onPaste=\{handlePaste\}/)
  assert.match(tsx, /onDrop=\{handleDrop\}/)
  assert.match(tsx, /onDragOver=\{handleDragOver\}/)
  assert.match(tsx, /type="file" multiple hidden/)
  assert.match(tsx, /getConversationModelOptions/)
  assert.match(tsx, /updateConversationModel/)
  assert.match(tsx, /openModelPicker\("model"\)/)
  assert.match(tsx, /openModelPicker\("effort"\)/)
  assert.match(tsx, /mvp-pending-attachment/)
  assert.match(tsx, /mvp-message-attachment/)
  assert.match(tsx, /mvp-model-option/)
  assert.match(css, /\.mvp-shell \.mvp-team-button\s*\{/)
  assert.match(css, /\.mvp-shell \.mvp-composer-select\s*\{/)
  assert.match(css, /\.mvp-shell \.mvp-pending-attachment\s*\{/)
  assert.match(css, /\.mvp-shell \.mvp-message-attachment\s*\{/)
  assert.match(css, /\.mvp-shell \.mvp-chat-pane\.is-dragging::after/)
})

test('conversation title drops the platform subtitle and keeps the Agent state on one line', () => {
  const tsx = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/MvpConversationView.tsx'), 'utf8')
  assert.equal(tsx.includes('mvp-conversation-config'), false)
  assert.equal(tsx.includes('主 Agent · {mainName}'), false)
  assert.equal(tsx.includes('sessionId.slice(0, 8)'), false)
  assert.match(tsx, /mainHeaderStatus/)
  assert.match(tsx, /mainHeaderTitle/)
  assert.match(tsx, /className="mvp-agent-heading"/)
  assert.match(tsx, /className="mvp-agent-status"/)
  assert.match(tsx, /className="mvp-agent-status-text"/)
})

test('quota status labels distinguish unconfigured, unread, failed and real states', () => {
  const base = { platformId: 'dsh', mode: 'auto', status: 'unknown', source: 'auto', kind: 'unknown', unit: '', credits: null, remaining: null, total: null, remainingPercent: null, plan: null, windows: [], resetsAt: null, updatedAt: null, summary: '未知' }
  assert.equal(quotaStatusText({ ...base, mode: 'unknown' }), '未配置')
  assert.equal(quotaStatusText({ ...base, mode: 'auto', status: 'unknown', error: null }), '尚未读取')
  assert.equal(quotaStatusText({ ...base, mode: 'auto', status: 'error', error: '读取失败' }), '读取失败')
  assert.equal(quotaStatusText({ ...base, mode: 'auto', status: 'ok', statusLabel: '充足' }), '充足')
  assert.equal(quotaStatusText({ ...base, mode: 'auto', status: 'ok', statusLabel: '充足', stale: true }), '待核实')
  assert.equal(quotaStatusText(null, true), '读取中')
})

test('the shared role table shows inline balance and a caller-rendered model column', () => {
  const platforms = [
    { platformId: 'dsh', platformName: 'DeepSeek Harness', installed: true, roleCapabilities: { main: true, worker: true, dispatch: true } },
    { platformId: 'codex', platformName: 'Codex', installed: true, roleCapabilities: { main: true, worker: true, dispatch: true } },
  ]
  const quotas = [{
    platformId: 'dsh', mode: 'auto', kind: 'credits', unit: 'CNY', credits: 12.29, remaining: 12.29,
    total: null, remainingPercent: null, windows: [], status: 'ok', statusLabel: '充足',
    summary: '12.29 CNY，未提供总额，按可用状态显示',
  }]
  const html = roles({
    platforms, draft: { main: 'codex', workers: ['dsh'] }, quotas, showBalance: true, modelColumn: true, sessionColumn: true,
    renderModel: (platform, role) => '[' + platform.platformId + ':' + role + ']',
    renderSession: (platform, role) => '{' + platform.platformId + ':' + role + '}',
  })
  assert.match(html, /<th scope="col">模型参数<\/th>/)
  assert.match(html, /class="agent-balance agent-balance--ok"/)
  assert.match(html, /12\.29 CNY/)
  assert.match(html, /\[dsh:worker\]/)
  assert.match(html, /\[codex:main\]/)
  assert.match(html, /<th scope="col">原生会话<\/th>/)
  assert.match(html, /agent-role-session/)
  assert.match(html, /\{dsh:worker\}/)
  assert.match(html, /agent-roles--sessions/)
  assert.match(html, /agent-role-scroll/)
})

test('project settings and the conversation team dialog share one role/balance/model table', () => {
  const settings = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/MvpProjectSettings.tsx'), 'utf8')
  const view = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/MvpConversationView.tsx'), 'utf8')
  assert.match(settings, /<AgentRoles/)
  assert.match(settings, /modelColumn/)
  assert.match(settings, /showBalance/)
  assert.match(settings, /<AgentModelFields/)
  assert.match(settings, /getProjectModelOptions/)
  assert.match(settings, /modelDefaults: modelDrafts/)
  assert.match(settings, /平台未就绪，启动后可读取模型/)
  assert.match(settings, /modelReadyKey/)
  assert.equal(settings.includes('mvp-balance-card'), false)
  assert.equal(settings.includes('mvp-compact-quota-list'), false)
  assert.match(view, /<AgentRoles/)
  assert.match(view, /mainLocked/)
  assert.match(view, /<AgentModelFields/)
  assert.match(view, /sessionColumn/)
  assert.match(view, /renderSession=/)
  assert.equal(view.includes('mvp-dialog-checklist'), false)
  const css = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/mvp-workbench.css'), 'utf8')
  const rolesSource = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/AgentRoles.tsx'), 'utf8')
  const fieldsSource = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/AgentModelFields.tsx'), 'utf8')
  const selectSource = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/AgentSelect.tsx'), 'utf8')
  assert.equal(rolesSource.includes('agent-balance-launch'), false)
  assert.equal(rolesSource.includes('onLaunch'), false)
  assert.equal(settings.includes('launchWorker'), false)
  assert.equal(settings.includes('workerNotice'), false)
  assert.match(fieldsSource, /<AgentSelect/)
  assert.equal(fieldsSource.includes('<select'), false)
  assert.match(selectSource, /createPortal/)
  assert.match(selectSource, /role="listbox"/)
  assert.match(css, /\.mvp-shell \.agent-select-trigger\s*\{[^}]*width:\s*100%/, 'selects fill their field')
  assert.match(css, /\.mvp-shell \.agent-model-selects > \.agent-model-field\s*\{[^}]*flex:\s*1 1 0/, 'model and effort fields share width consistently')
  assert.match(css, /\.mvp-shell \.agent-model-selects\s*\{[^}]*flex-wrap:\s*nowrap/, 'model fields stay horizontal')
  assert.match(css, /\.mvp-shell \.agent-roles--models\s*\{[^}]*table-layout:\s*fixed/)
  assert.match(css, /\.mvp-shell \.mvp-modal:has\(\.agent-roles\)\s*\{[^}]*width:\s*min\(920px, 100%\)/)
  assert.match(css, /\.mvp-shell \.agent-roles--sessions\s*\{[^}]*min-width:\s*980px/)
  assert.match(css, /\.mvp-shell \.mvp-modal:has\(\.agent-roles--sessions\)\s*\{[^}]*width:\s*min\(1220px, 100%\)/)
  const balanceRule = css.match(/\.mvp-shell \.agent-balance \{([^}]*)\}/)
  assert.ok(balanceRule, 'the inline balance rule must exist')
  assert.match(balanceRule[1], /margin-left:\s*0/)
  assert.match(balanceRule[1], /background:\s*transparent/)
  assert.doesNotMatch(balanceRule[1], /border-radius:\s*[1-9]/)
})

test('native apps can be relaunched into automation mode for reading model catalogs', () => {
  const settings = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/MvpProjectSettings.tsx'), 'utf8')
  const main = fs.readFileSync(path.resolve(__dirname, '../src/electron/main.cjs'), 'utf8')
  const preload = fs.readFileSync(path.resolve(__dirname, '../src/electron/preload.cjs'), 'utf8')
  const types = fs.readFileSync(path.resolve(__dirname, '../src/shared/platforms.ts'), 'utf8')
  assert.match(settings, /relaunchForModel/)
  assert.match(settings, /window\.confirm/)
  assert.match(settings, /以读取模型/)
  assert.match(main, /desktop:relaunch-platform/)
  assert.match(main, /CloseMainWindow/)
  assert.match(main, /Stop-Process -Force/)
  assert.match(preload, /relaunchPlatform: .*desktop:relaunch-platform/)
  assert.match(types, /relaunchPlatform\(platformId: DesktopPlatformId\): Promise<DesktopPlatformLaunchResult>/)
})

test('conversation and project deletion are wired from the sidebar through IPC', () => {
  const workbench = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/MvpWorkbench.tsx'), 'utf8')
  const main = fs.readFileSync(path.resolve(__dirname, '../src/electron/main.cjs'), 'utf8')
  const preload = fs.readFileSync(path.resolve(__dirname, '../src/electron/preload.cjs'), 'utf8')
  const types = fs.readFileSync(path.resolve(__dirname, '../src/shared/desktop.ts'), 'utf8')
  const store = fs.readFileSync(path.resolve(__dirname, '../src/electron/conversation-store.cjs'), 'utf8')
  assert.match(workbench, /deleteConversation/)
  assert.match(workbench, /deleteProject/)
  assert.match(workbench, /Trash2/)
  assert.match(workbench, /删除对话：/)
  assert.match(workbench, /删除项目：/)
  assert.equal(workbench.includes('window.confirm'), false)
  assert.match(workbench, /mvp-danger-button/)
  assert.match(workbench, /mvp-confirm-target/)
  assert.match(main, /desktop:delete-conversation/)
  assert.match(main, /desktop:delete-project/)
  assert.match(main, /shell\.trashItem\(project\.root\)/)
  assert.equal(main.includes('至少保留一个项目'), false)
  assert.match(main, /function deactivateProject\(\)/)
  assert.match(main, /deactivateProject\(\)/)
  assert.equal(workbench.includes('项目库至少保留一个项目'), false)
  assert.match(workbench, /回到空项目库/)
  assert.match(main, /AGENTHUB_USER_DATA_DIR/)
  assert.match(store, /removeByProject\(projectId\)/)
  assert.match(preload, /deleteConversation: .*desktop:delete-conversation/)
  assert.match(preload, /deleteProject: .*desktop:delete-project/)
  assert.match(types, /deleteConversation\(conversationId: string\)/)
  assert.match(types, /deleteProject\(projectId: string\)/)
})

test('balance labels map to distinct critical, low, moderate and plenty colors', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/mvp-workbench.css'), 'utf8')
  const platforms = [{ platformId: 'dsh', platformName: 'DSH', installed: true, roleCapabilities: { main: true, worker: true, dispatch: true } }]
  const base = { platformId: 'dsh', mode: 'auto', kind: 'credits', unit: 'CNY', total: null, remainingPercent: null, windows: [], summary: '' }
  const critical = roles({ platforms, draft: { main: 'dsh', workers: [] }, showBalance: true, quotas: [{ ...base, credits: 4, remaining: 4, status: 'low', statusLabel: '低' }] })
  const moderate = roles({ platforms, draft: { main: 'dsh', workers: [] }, showBalance: true, quotas: [{ ...base, credits: 30, remaining: 30, status: 'ok', statusLabel: '较充足' }] })
  const plenty = roles({ platforms, draft: { main: 'dsh', workers: [] }, showBalance: true, quotas: [{ ...base, credits: 80, remaining: 80, status: 'ok', statusLabel: '充足' }] })
  assert.match(critical, /agent-balance--critical/)
  assert.match(moderate, /agent-balance--moderate/)
  assert.match(plenty, /agent-balance--ok/)
  assert.match(css, /\.agent-balance--critical \.agent-balance-value/)
  assert.match(css, /\.agent-balance--moderate \.agent-balance-value/)
})

test('the redesigned AgentHub mark, window icon and favicon are wired to the new assets', () => {
  const brand = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/Brand.tsx'), 'utf8')
  const main = fs.readFileSync(path.resolve(__dirname, '../src/electron/main.cjs'), 'utf8')
  const html = fs.readFileSync(path.resolve(__dirname, '../src/desktop/index.html'), 'utf8')
  const icon = fs.readFileSync(path.resolve(__dirname, '../src/electron/assets/agent-hub.ico'))
  const png = fs.readFileSync(path.resolve(__dirname, '../src/electron/assets/agent-hub-256.png'))
  assert.match(brand, /viewBox="0 0 64 64"/)
  assert.match(brand, /#FFB347/)
  assert.match(brand, /useId\(\)/)
  assert.match(main, /path\.join\(__dirname, 'assets', 'agent-hub\.ico'\)/)
  assert.match(html, /data:image\/svg\+xml;base64,/)
  assert.equal(icon.readUInt16LE(0), 0)
  assert.equal(icon.readUInt16LE(2), 1)
  assert.ok(icon.readUInt16LE(4) >= 7, 'the ICO carries all Windows display sizes')
  assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG')
  assert.equal(png.readUInt32BE(16), 256)
  assert.equal(png.readUInt32BE(20), 256)
})

test('sub-agent area scopes the task flow to the conversation and nests execution records', () => {
  const view = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/MvpConversationView.tsx'), 'utf8')
  const threads = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/MvpSubagentThreads.tsx'), 'utf8')
  assert.match(view, /MvpSubagentThreads/)
  assert.doesNotMatch(view, /MvpWorkerPanel|Worker 状态|子 Agent 记录|mvp-subagent-feed/)
  assert.match(threads, /groupSubagentThreads/)
  assert.match(threads, /taskRecordGroups/)
  assert.match(threads, /renderTodoRecords/)
  assert.match(threads, /readHandoffDocument/)
  assert.match(threads, /cancelPlatformWorker/)
  assert.match(threads, /<MvpGoalPlan/)
  assert.match(threads, /aria-expanded=\{showHistory\}/)
  assert.match(threads, /mvp-history-group/)
  assert.match(threads, /<h3><Network[^>]*\/>任务流程<\/h3>/, 'the pane title matches the scoped task flow')
  assert.doesNotMatch(threads, /子 Agent 线程/, 'task flow must not be labelled as only sub-agent threads')
  assert.doesNotMatch(threads, /ThreadCard|TodoList|返回列表|mvp-thread-back/)
  assert.doesNotMatch(threads, /MvpTaskStrip|MvpTaskDetailsDialog|getProjectTasks/)
  const settings = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/MvpProjectSettings.tsx'), 'utf8')
  assert.doesNotMatch(settings, /MvpTaskStrip|MvpTaskDetailsDialog|getProjectTasks/)
})

test('goal plan view renders real node dependencies, pending acceptance and continuation closure', () => {
  const html = goalPlan({ plan: {
    nodes: [
      { id: 'N1', title: '实现', dependsOn: [], status: 'done' },
      { id: 'N2', title: '验证', dependsOn: ['N1'], status: 'blocked' },
    ],
    todos: [
      { id: 'T1', nodeId: 'N1', title: '实现并运行', owner: 'codex', status: 'done', deliverables: ['outbox/report.md'], acceptanceCriteria: ['完成后验证'], acceptance: { decision: 'accepted', actor: 'main-agent', reason: 'verified' } },
      { id: 'P1', nodeId: 'N2', title: '原失败验证', owner: 'workbuddy', status: 'blocked', resolution: 'superseded_by_continuation', supersededBy: 'C1' },
      { id: 'C1', nodeId: 'N2', title: '续作验证', owner: 'codex', status: 'pending_acceptance', dispatchId: 'dsp-c1' },
    ],
    complete: false, pendingTodoCount: 2, pendingNodeCount: 1, resolvedTodoCount: 1, readyTodoIds: ['C1'], updatedAt: '2026-12-30T01:00:00.000Z',
  } })
  assert.match(html, /节点工作流/)
  assert.match(html, /节点 1\/2/)
  assert.match(html, /已解决 1\/3/)
  assert.match(html, /aria-valuenow="33"/)
  assert.match(html, /前置节点 N1/)
  assert.match(html, /WorkBuddy/)
  assert.match(html, /待验收/)
  assert.match(html, /原状态保留 · 已由续作 C1 完成/)
  assert.match(html, /交付物/)
  assert.match(html, /outbox\/report\.md/)
  assert.match(html, /验收标准 1 项/)
  assert.match(html, /验收：通过 · 主 Agent/)
  assert.doesNotMatch(html, /无前置节点/)
  assert.match(html, /id="goal-todo-C1"/)
  assert.doesNotMatch(html, /Worker 状态|子 Agent 记录/)
})

test('task-flow rows bound titles and expose full text with platform and status alignment', () => {
  const sourceTitle = 'T-0018 剩余 P1（豆包真实取消/分页/历史 profile、截图、spikes ACL）核实与处理'
  const clipped = compactTaskTitle(sourceTitle, goalTitleLimits.todo)
  assert.equal([...clipped].length, goalTitleLimits.todo)
  assert.ok(clipped.endsWith('…'))
  assert.equal(compactTaskTitle('短标题', goalTitleLimits.todo), '短标题')
  assert.equal(compactTaskTitle('🧪'.repeat(30), 5), '🧪🧪🧪🧪…')
  const html = goalPlan({ plan: {
    nodes: [{ id: 'N1', title: 'T-0018 S1/S2 收尾：第四轮复核与隔离 QA', dependsOn: [], status: 'in_progress' }],
    todos: [{ id: 'P1', nodeId: 'N1', title: sourceTitle, owner: 'workbuddy', status: 'blocked' }],
    pendingTodoCount: 1, resolvedTodoCount: 0, complete: false,
  }, platforms: [{ platformId: 'workbuddy', iconDataUrl: 'data:image/png;base64,AA==' }] })
  const visible = html.match(/class="mvp-goal-todo-title"[^>]*>([^<]+)</)?.[1] || ''
  assert.ok([...visible].length <= goalTitleLimits.todo)
  assert.ok(visible.endsWith('…'))
  assert.ok(html.includes('title="' + sourceTitle + '"'))
  assert.ok(html.includes('aria-label="' + sourceTitle + '，WorkBuddy，受阻"'))
  assert.ok(html.includes('data:image/png;base64,AA=='))
  assert.ok(html.includes('class="mvp-goal-todo-platform"'))
  assert.ok(html.includes('class="mvp-badge">受阻</span>'))
  const unassignedHtml = goalPlan({ plan: {
    nodes: [{ id: 'N1', title: '等待确认', dependsOn: [], status: 'in_progress' }],
    todos: [{ id: 'G1', nodeId: 'N1', title: '等待用户现场确认', owner: null, status: 'unassigned' }],
    pendingTodoCount: 1, resolvedTodoCount: 0, complete: false,
  } })
  assert.ok(unassignedHtml.includes('mvp-goal-todo-platform mvp-goal-todo-platform--empty'))
  assert.ok(unassignedHtml.includes('>未分配<'))
  assert.ok(html.includes('mvp-goal-todo-full'))
  assert.ok(html.includes('<span>标题</span>'))
  const css = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/mvp-workbench.css'), 'utf8')
  assert.ok(css.includes('grid-template-columns: minmax(0, 1fr) 92px 58px 14px'))
  assert.ok(css.includes('.mvp-goal-todo-platform .agent-identity'))
  assert.ok(css.includes('.mvp-goal-todo .mvp-badge::before'))
  assert.ok(css.includes('.mvp-goal-todo--in_progress .mvp-badge'))
  assert.ok(css.includes('.mvp-goal-todo--pending_acceptance .mvp-badge'))
  assert.ok(css.includes('.mvp-goal-todo--failed .mvp-badge'))
  assert.ok(css.includes('.mvp-goal-node-head .mvp-badge::before'))
  assert.ok(css.includes('grid-template-columns: 13px minmax(0, 1fr) auto 58px'))
  const view = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/MvpGoalPlan.tsx'), 'utf8')
  assert.match(view, /platforms=\{platforms\}/)
  assert.match(view, /compactTaskTitle\(node\.title, GOAL_NODE_TITLE_MAX\)/)
})

test('platform filter limits the node workflow to that platform and resolves continuations with the full plan', () => {
  const plan = {
    nodes: [
      { id: 'N1', title: '复核', dependsOn: [], status: 'in_progress' },
      { id: 'N2', title: '验收', dependsOn: [], status: 'not_started' },
    ],
    todos: [
      { id: 'Q', nodeId: 'N1', title: '旧验证', owner: 'workbuddy', status: 'blocked', resolution: 'superseded_by_continuation', supersededBy: 'QRT' },
      { id: 'QRT', nodeId: 'N1', title: '续作验证', owner: 'workbuddy', status: 'done' },
      { id: 'P1', nodeId: 'N1', title: '剩余项', owner: 'workbuddy', status: 'assigned' },
      { id: 'C1', nodeId: 'N1', title: 'Codex 复核', owner: 'codex', status: 'assigned' },
      { id: 'G1', nodeId: 'N2', title: '真实用户确认', owner: null, status: 'unassigned' },
    ],
    complete: false, pendingTodoCount: 3, pendingNodeCount: 2, resolvedTodoCount: 2, readyTodoIds: ['P1', 'C1', 'G1'], updatedAt: '2026-12-30T06:00:00.000Z',
  }
  assert.equal(filterGoalPlan(plan, 'all'), plan)
  const workbuddy = filterGoalPlan(plan, 'workbuddy')
  assert.deepEqual(workbuddy.todos.map(todo => todo.id), ['Q', 'QRT', 'P1'])
  assert.deepEqual(workbuddy.nodes.map(node => node.id), ['N1'])
  assert.equal(workbuddy.resolvedTodoCount, 2)
  assert.equal(workbuddy.pendingTodoCount, 1)
  assert.equal(workbuddy.pendingNodeCount, 1)
  const codex = filterGoalPlan(plan, 'codex')
  assert.deepEqual(codex.todos.map(todo => todo.id), ['C1'])
  assert.deepEqual(codex.nodes.map(node => node.id), ['N1'])
  const doubao = filterGoalPlan(plan, 'doubao')
  assert.deepEqual(doubao.todos, [])
  assert.deepEqual(doubao.nodes, [])

  const crossOwner = filterGoalPlan({ ...plan, nodes: [plan.nodes[0]], readyTodoIds: [], todos: [
    { id: 'C2', nodeId: 'N1', title: 'Codex 旧验证', owner: 'codex', status: 'blocked', resolution: 'superseded_by_continuation', supersededBy: 'W2' },
    { id: 'W2', nodeId: 'N1', title: 'WorkBuddy 续作', owner: 'workbuddy', status: 'done' },
  ] }, 'codex')
  assert.deepEqual(crossOwner.todos.map(todo => todo.id), ['C2'])
  assert.equal(crossOwner.resolvedTodoCount, 1)
  assert.equal(crossOwner.pendingTodoCount, 0)
  assert.equal(crossOwner.complete, false)
})

test('goal plan progress comes from the current plan and delivery details stay under the todo', () => {
  const plan = {
    nodes: [
      { id: 'N1', title: '交付收尾', dependsOn: [], status: 'in_progress' },
      { id: 'N2', title: '真实用户验收', dependsOn: [], status: 'not_started' },
    ],
    todos: [
      { id: 'C1', nodeId: 'N1', title: 'Codex 复核', owner: 'codex', status: 'assigned' },
      { id: 'W1', nodeId: 'N1', title: 'WorkBuddy 复测', owner: 'workbuddy', status: 'done', deliverables: ['outbox/report.md'], acceptance: { decision: 'accepted', actor: 'main-agent', reason: '验证通过' } },
      { id: 'G1', nodeId: 'N2', title: '真实用户确认', owner: null, status: 'unassigned' },
    ],
    complete: false, pendingTodoCount: 2, pendingNodeCount: 2, resolvedTodoCount: 1, readyTodoIds: ['C1', 'G1'], updatedAt: null,
  }
  const html = goalPanel({ plan, renderTodoRecords: todoId => 'records:' + todoId })
  assert.match(html, /节点工作流/)
  assert.match(html, /已解决 1\/3/)
  assert.match(html, /节点 0\/2/)
  assert.match(html, /aria-valuenow="33"/)
  assert.match(html, /交付物/)
  assert.match(html, /outbox\/report\.md/)
  assert.match(html, /验收：通过 · 主 Agent/)
  assert.match(html, /records:W1/)
  assert.match(html, /records:C1/)
  assert.doesNotMatch(html, /任务详情|项目任务进展/)
})

test('goal plan progress is measured only from the goal plan', () => {
  const progress = goalPlanProgress({ nodes: [{ status: 'done' }, { status: 'in_progress' }], todos: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], resolvedTodoCount: 2 })
  assert.equal(progress.resolvedTodos, 2)
  assert.equal(progress.totalTodos, 3)
  assert.equal(progress.doneNodes, 1)
  assert.equal(progress.totalNodes, 2)
  assert.equal(progress.percent, 67)
  assert.equal(goalPlanProgress(null).percent, 0)
})

test('dispatches are nested under their todo and unlinked history remains separate', () => {
  const plan = {
    nodes: [{ id: 'N1', title: '交付', dependsOn: [], status: 'in_progress' }],
    todos: [
      { id: 'W1', nodeId: 'N1', title: 'W1', owner: 'workbuddy', status: 'in_progress', dispatchId: 'd2' },
      { id: 'C1', nodeId: 'N1', title: 'C1', owner: 'codex', status: 'assigned' },
    ],
    complete: false, pendingTodoCount: 2, pendingNodeCount: 1, resolvedTodoCount: 0, readyTodoIds: [], updatedAt: null,
  }
  const dispatch = (dispatchId, todoId) => ({ dispatchId, platformId: 'workbuddy', session: todoId ? { todoId } : null, feed: null, workerEvents: [], status: 'delivered', request: dispatchId, response: '', lastAt: '2026-12-30T06:00:00.000Z' })
  const threads = [
    { key: 't1', platformId: 'workbuddy', nativeSessionId: 's1', sessions: [], dispatches: [dispatch('d1', 'W1'), dispatch('d2'), dispatch('d5')], active: false, statusState: 'unknown', lastAt: null, todoIds: ['W1'] },
    { key: 't2', platformId: 'codex', nativeSessionId: 's2', sessions: [], dispatches: [dispatch('d3', 'C1')], active: false, statusState: 'unknown', lastAt: null, todoIds: ['C1'] },
    { key: 't3', platformId: 'workbuddy', nativeSessionId: 's3', sessions: [], dispatches: [dispatch('d4')], active: false, statusState: 'unknown', lastAt: null, todoIds: [] },
  ]
  const result = taskRecordGroups(threads, plan)
  assert.deepEqual(result.recordsByTodo.get('W1')[0].dispatches.map(item => item.dispatchId), ['d1', 'd2', 'd5'])
  assert.deepEqual(result.recordsByTodo.get('C1')[0].dispatches.map(item => item.dispatchId), ['d3'])
  assert.deepEqual(result.orphanGroups.map(group => group.key), ['t3'])
  assert.deepEqual(result.orphanGroups[0].dispatches.map(item => item.dispatchId), ['d4'])
  assert.equal(taskRecordGroups(threads, null).orphanGroups.length, 3)
})

test('goal alert view surfaces the persisted host lastAlert and MvpGoalPlan polls it', () => {
  const html = goalAlert({ alert: { reason: 'no-progress', at: '2026-12-29T21:07:40.932Z', decision: { reason: 'no-progress', action: 'alert' } } })
  assert.match(html, /宿主告警/)
  assert.match(html, /no-progress/)
  assert.match(html, /连续自动继续没有产生新进展/)
  assert.match(html, /mvp-goal-alert/)
  const source = fs.readFileSync(path.join(__dirname, '../src/desktop/src/components/MvpGoalPlan.tsx'), 'utf8')
  assert.match(source, /result\.goal\.lastAlert/)
  assert.match(source, /result\.goal\.status === "active"/)
  assert.match(source, /GoalAlertView/)
  assert.match(source, /onPlatformLoopAlert/)
  const css = fs.readFileSync(path.join(__dirname, '../src/desktop/src/components/mvp-workbench.css'), 'utf8')
  assert.match(css, /\.mvp-goal-alert\b/)
  const threadsSource = fs.readFileSync(path.join(__dirname, '../src/desktop/src/components/MvpSubagentThreads.tsx'), 'utf8')
  assert.match(threadsSource, /thread-dispatch-/)
  assert.match(threadsSource, /taskRecordGroups/)
  assert.match(threadsSource, /renderTodoRecords/)
  const preload = fs.readFileSync(path.join(__dirname, '../src/electron/preload.cjs'), 'utf8')
  assert.match(preload, /onPlatformLoopAlert: \(listener\) => subscribe\('desktop:platform-loop-alert', listener\)/)
  const types = fs.readFileSync(path.join(__dirname, '../src/shared/desktop.ts'), 'utf8')
  assert.match(types, /onPlatformLoopAlert\(listener: \(alert: DesktopPlatformLoopAlert\) => void\)/)
})


test('compact workflow summary retains the current node and separates pending acceptance from resolution', () => {
  const html = goalPlan({ expanded: false, plan: {
    nodes: [{ id: 'N1', title: '桌面复核', status: 'in_progress', dependsOn: [] }],
    todos: [{ id: 'todo', nodeId: 'N1', title: '完整派发正文', owner: 'codex', status: 'pending_acceptance' }],
    pendingTodoCount: 1, resolvedTodoCount: 0, complete: false,
  } })
  assert.match(html, /aria-expanded="false"/)
  assert.match(html, /桌面复核/)
  assert.match(html, /已解决 0\/1/)
  assert.match(html, /1 项待验收/)
  assert.doesNotMatch(html, /完整派发正文/)
})
