#!/usr/bin/env node
/**
 * celest-bot —— QQ 群「谁是卧底」
 *
 * 启动：
 *   node src/main.ts --env-file ../env-secrets.sh
 * 需要的环境变量：
 *   QQ_BOT_APP_ID / QQ_BOT_APP_SECRET  机器人凭证
 *   CELEST_BOT_OPENID                  可选：机器人自己的 member_openid（不填则首次 @ 时自动学习）
 *   QQ_API_BASE                        可选：默认 https://api.bot.qq.com
 */
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { QQApi } from './qq/api.ts'
import { Gateway } from './qq/gateway.ts'
import { UndercoverService } from './bot/service.ts'
import { startAgentApi } from './agent/api.ts'

const stamp = (): string => new Date().toISOString().slice(11, 19)
const log = (line: string): void => console.log(`[${stamp()}] ${line}`)

function loadEnvFile(file: string): void {
  const text = readFileSync(file, 'utf8')
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    const key = m[1] ?? ''
    let value = (m[2] ?? '').trim()
    const quoted = value.match(/^(['"])([\s\S]*)\1$/)
    value = quoted ? (quoted[2] ?? '') : value.replace(/\s+#.*$/, '')
    if (key && process.env[key] === undefined) process.env[key] = value
  }
}

const args = process.argv.slice(2)
const envIndex = args.indexOf('--env-file')
if (envIndex >= 0 && args[envIndex + 1]) {
  loadEnvFile(args[envIndex + 1] as string)
  log(`已载入环境变量：${args[envIndex + 1]}`)
}

const appId = process.env.QQ_BOT_APP_ID || process.env.QQ_APP_ID || ''
const appSecret = process.env.QQ_BOT_APP_SECRET || process.env.QQ_APP_SECRET || ''
if (!appId || !appSecret) {
  console.error('缺少 QQ_BOT_APP_ID / QQ_BOT_APP_SECRET')
  process.exit(1)
}

const api = new QQApi(appId, appSecret)
const service = new UndercoverService(api, { log })
const gateway = new Gateway(api, {
  log,
  onDispatch: (eventName, data, rootEventId) => service.onDispatch(eventName, data, rootEventId),
})

log(`启动 celest-bot（appId=${appId}）`)
void gateway.start()

if (process.env.CELEST_AGENT_ENABLED === '1') {
  const token = process.env.CELEST_AGENT_TOKEN || ''
  if (!token) {
    log('⚠ CELEST_AGENT_ENABLED=1 但缺少 CELEST_AGENT_TOKEN，Agent API 未启动')
  } else {
    const port = Number(process.env.CELEST_AGENT_PORT || 8790)
    startAgentApi({ port, token, host: service, log })
  }
}

const shutdown = (signal: string): void => {
  log(`收到 ${signal}，退出`)
  gateway.stop()
  process.exit(0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
