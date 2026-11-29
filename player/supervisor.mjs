#!/usr/bin/env node
/**
 * celest-player 的 supervisor：轮询 celest-bot 的 Agent API，轮到自己时调一次
 * `dsh --profile headless`，解析 JSON 后把动作提交回去。
 *
 * 只依赖 Node 24 内置能力；不读取 celest-bot 仓库、不接触词库。
 */
import process from 'node:process'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = dirname(fileURLToPath(import.meta.url))
const BASE = (process.env.CELEST_BOT_AGENT_URL || 'http://127.0.0.1:8790').replace(/\/$/, '')
const TOKEN = process.env.CELEST_AGENT_TOKEN || ''
const DSH = process.env.CELEST_DSH_BIN || 'dsh'
const MODEL_TIMEOUT_MS = Number(process.env.CELEST_MODEL_TIMEOUT_MS || 35000)
const POLL_WAIT_MS = Number(process.env.CELEST_POLL_WAIT_MS || 3000)
const PROMPT = readFileSync(join(DIR, 'prompt.md'), 'utf8')

const log = (line) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${line}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (!TOKEN) {
  console.error('缺少 CELEST_AGENT_TOKEN')
  process.exit(1)
}

async function api(path, init = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(40_000),
  })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* ignore */ }
  if (!res.ok) throw new Error(`${res.status} ${json?.error || text.slice(0, 200)}`)
  return json
}

function runModel(prompt) {
  return new Promise((resolve, reject) => {
    const child = spawn(DSH, ['--profile', 'headless', '--approval-policy', 'never', '-'], {
      cwd: DIR,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('model_timeout'))
    }, MODEL_TIMEOUT_MS)
    child.stdout.on('data', (d) => { out += String(d) })
    child.stderr.on('data', (d) => { err += String(d) })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) reject(new Error(`dsh exit ${code}: ${err.slice(-400)}`))
      else resolve(out)
    })
    child.stdin.end(prompt)
  })
}

function parseAction(raw) {
  const text = String(raw).replace(/```[a-zA-Z]*/g, '').replace(/```/g, '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try { return JSON.parse(text.slice(start, end + 1)) } catch { return null }
}

function buildPrompt(s) {
  const transcript = (s.transcript || [])
    .map((r) => `${r.seat}号（第${r.round}轮 ${r.phase}）：${r.text}`)
    .join('\n') || '（还没有人发言）'
  const alive = (s.alive || [])
    .map((a) => `${a.seat}号 ${a.name}${a.self ? '（你）' : ''}`)
    .join('、')
  const rules = s.phase === 'speaking'
    ? '现在轮到你发言。用一句话描述你的词；顺序发言下说“说完”我会帮你 /过。'
    : '现在是投票阶段。从候选人里选一个座位号，或者弃票。'
  return PROMPT
    .replaceAll('{{seat}}', String(s.seat))
    .replaceAll('{{word}}', String(s.word))
    .replaceAll('{{round}}', String(s.round))
    .replaceAll('{{phase}}', String(s.phase))
    .replaceAll('{{alive}}', alive)
    .replaceAll('{{transcript}}', transcript)
    .replaceAll('{{rules}}', rules)
    .replaceAll('{{candidates}}', (s.voteCandidates || []).join('、'))
}

async function submit(s, action) {
  const body = { expectSeq: s.seq, ...action }
  return api('/agent/act', { method: 'POST', body: JSON.stringify(body) })
}

async function act(s) {
  let action = null
  try {
    const started = Date.now()
    const raw = await runModel(buildPrompt(s))
    action = parseAction(raw)
    log(`模型返回 ${Date.now() - started}ms${action ? '' : '（不是 JSON）'}`)
  } catch (err) {
    log(`模型调用失败：${err.message}`)
  }

  if (s.phase === 'speaking') {
    const say = action && typeof action.say === 'string' ? action.say.trim().slice(0, 200) : ''
    if (say) await submit(s, { type: 'say', text: say })
    // AI 一轮只说一句：不管顺序还是自由发言，说完就过
    const shouldPass = true
    if (shouldPass) {
      const fresh = await api('/agent/state?since=0&wait=0')
      if (fresh.inGame && fresh.yourTurn && fresh.phase === 'speaking') {
        await submit(fresh, { type: 'pass' })
      }
    }
    return
  }

  if (s.phase === 'voting') {
    const vote = action && Number.isInteger(action.vote) ? action.vote : null
    if (vote !== null) await submit(s, { type: 'vote', seat: vote })
    else await submit(s, { type: 'abstain' })
  }
}

async function main() {
  log(`supervisor 启动：${BASE}`)
  let since = 0
  for (;;) {
    try {
      const s = await api(`/agent/state?since=${since}&wait=${POLL_WAIT_MS}`)
      since = Number(s.seq || 0)
      if (!s.inGame) { await sleep(3000); continue }
      if (!s.yourTurn) continue
      log(`轮到我：${s.phase} 第${s.round}轮（${s.seat}号）`)
      await act(s)
    } catch (err) {
      log(`循环异常：${err.message}`)
      await sleep(2000)
    }
  }
}

void main()
