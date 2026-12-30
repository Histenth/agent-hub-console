import 'dotenv/config'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

export const repoRoot = path.resolve(here, '../..')

function homeDir(value: string | undefined, fallback: string): string {
  if (!value) return fallback
  return path.resolve(value.replace(/^~(?=$|[\\/])/, os.homedir()))
}

export const config = {
  repoRoot,
  agenthubHome: homeDir(process.env.AGENTHUB_HOME, path.join(os.homedir(), 'AgentHub')),
  codexHome: homeDir(process.env.CODEX_HOME, path.join(os.homedir(), '.codex')),
  workbuddyHome: homeDir(process.env.WORKBUDDY_DATA_HOME, path.join(os.homedir(), '.workbuddy')),
  dshHome: homeDir(process.env.DSH_HOME, path.join(os.homedir(), '.dsh')),
  port: Number(process.env.PORT || 4310),
  host: process.env.HOST || '127.0.0.1',
  consoleStateDir: path.join(homeDir(process.env.AGENTHUB_HOME, path.join(os.homedir(), 'AgentHub')), '机器', 'state', 'agent-console'),
  get platformsFile(): string {
    return path.join(this.consoleStateDir, 'platforms.json')
  },
}
