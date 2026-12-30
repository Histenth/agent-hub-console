'use strict'

// Honest, user-facing declaration of what AgentHub can prove for each
// platform at each orchestration stage. 'partial' always carries a note about
// the missing guarantee; it must not be presented as full support.

const STAGES = ['display', 'bind', 'plan', 'deliver', 'receive', 'pause', 'handoff', 'accept']
const SUPPORT = new Set(['yes', 'partial', 'no'])

function stage(supported, note) {
  if (!SUPPORT.has(supported)) throw new Error('invalid capability value')
  return { supported, note }
}

const PLATFORM_NAMES = { dsh: 'DeepSeek Harness', codex: 'Codex', workbuddy: 'WorkBuddy', doubao: '豆包' }

const MATRIX = {
  dsh: {
    display: stage('yes', '读取并显示原生会话与消息'),
    bind: stage('yes', '主对话 1:1 绑定原生会话；历史会话仍受 DSH ACP cwd 约束'),
    plan: stage('yes', '作为主 Agent 时通过 AgentHub MCP 创建版本化工作单'),
    deliver: stage('yes', '通过独立 ACP 会话派发子任务'),
    receive: stage('partial', '可收到最终助手文本与 sessionId；sent/running 来自平台信号，不能证明独立接收/执行凭据'),
    pause: stage('partial', '可取消当前等待并向 ACP 发送 cancel，但没有可靠的停止确认和释放凭据'),
    handoff: stage('partial', '工具级转交预览与门已实现（旧平台失权、在途检查、用户确认），但没有界面转交入口，停止确认不是平台凭据'),
    accept: stage('yes', '主 Agent 可通过编排工具验收；也支持用户在任务详情验收'),
  },
  codex: {
    display: stage('yes', '读取并显示 Codex 主会话与子 Agent 活动'),
    bind: stage('yes', '主会话绑定 Codex thread，支持 resume 原 thread'),
    plan: stage('yes', '作为主 Agent 时通过 AgentHub MCP 创建版本化工作单'),
    deliver: stage('yes', '通过官方 Codex CLI 在项目内执行子任务'),
    receive: stage('partial', '可收到最终文本与 thread id；sent/running 来自进程和事件信号，不能证明独立接收/执行凭据'),
    pause: stage('no', '当前没有把子进程停止/退出确认接入工作单状态'),
    handoff: stage('partial', '工具级转交预览与门已实现（旧平台失权、在途检查、用户确认），但没有界面转交入口，停止确认不是平台凭据'),
    accept: stage('yes', '主 Agent 可通过编排工具验收；也支持用户在任务详情验收'),
  },
  workbuddy: {
    display: stage('yes', '读取并显示原生会话消息与忙碌状态'),
    bind: stage('yes', '主对话与原生会话 1:1 绑定；发送前校验会话未漂移'),
    plan: stage('yes', '作为主 Agent 时通过自身 MCP Hub 暴露的编排工具创建版本化工作单'),
    deliver: stage('yes', '通过原生桌面会话派发子任务'),
    receive: stage('partial', '可收到最终回复与 sessionId；sent/running 来自原生 UI 状态，不能证明独立接收/执行凭据'),
    pause: stage('partial', '存在停止生成的原生 UI 辅助，但未形成可靠停止确认与工作单释放凭据'),
    handoff: stage('partial', '工具级转交预览与门已实现（旧平台失权、在途检查、用户确认），但没有界面转交入口，停止确认不是平台凭据'),
    accept: stage('yes', '主 Agent 可通过编排工具验收；也支持用户在任务详情验收'),
  },
  doubao: {
    display: stage('yes', '读取并显示豆包原生会话消息'),
    bind: stage('yes', '主对话与原生会话 1:1 绑定；发送前校验会话一致'),
    plan: stage('partial', '本地 CLI 可派发/查额度，但没有暴露编排工具命令，主 Agent 不能仅靠 CLI 管理工作单'),
    deliver: stage('yes', '通过原生桌面会话派发子任务'),
    receive: stage('partial', '可收到最终回复与 sessionId；sent/running 来自原生 UI 状态，不能证明独立接收/执行凭据'),
    pause: stage('partial', '存在停止生成的原生 UI 辅助，但未形成可靠停止确认与工作单释放凭据'),
    handoff: stage('partial', '工具级转交预览与门已实现（旧平台失权、在途检查、用户确认），但没有界面转交入口，停止确认不是平台凭据'),
    accept: stage('partial', '目前通过 AgentHub 任务详情由用户验收；豆包本地 CLI 未暴露编排验收命令'),
  },
}

function capabilitiesFor(platformId) {
  const matrix = MATRIX[String(platformId || '')]
  if (!matrix) throw new Error('未知平台：' + platformId)
  return {
    platformId: String(platformId),
    platformName: PLATFORM_NAMES[platformId],
    stages: STAGES.map(id => ({ id, ...matrix[id] })),
  }
}

function listOrchestrationCapabilities() {
  return Object.keys(MATRIX).map(capabilitiesFor)
}

module.exports = { STAGES, PLATFORM_NAMES, capabilitiesFor, listOrchestrationCapabilities, stages: STAGES }
