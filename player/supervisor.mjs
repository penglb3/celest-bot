#!/usr/bin/env node
/**
 * celest-player 的 supervisor：
 *  - 每局复用同一个 DSH session（--session-id），保留上下文，支持后续闲聊；
 *  - 轮到自己时调一次 headless，解析 JSON 后提交动作；
 *  - 一局结束后只把脱敏复盘落盘；每天 00:30（北京时间）批量复盘当天所有对局，
 *    把多局里反复出现的规律合并进 memory.md，避免单局过拟合。
 *
 * 只依赖 Node 24 内置能力；不读取 celest-bot 仓库、不接触词库。
 */
import process from 'node:process'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = dirname(fileURLToPath(import.meta.url))
const BASE = (process.env.CELEST_BOT_AGENT_URL || 'http://127.0.0.1:8790').replace(/\/$/, '')
const TOKEN = process.env.CELEST_AGENT_TOKEN || ''
const DSH = process.env.CELEST_DSH_BIN || 'dsh'
const MODEL_TIMEOUT_MS = Number(process.env.CELEST_MODEL_TIMEOUT_MS || 40000)
const POLL_WAIT_MS = Number(process.env.CELEST_POLL_WAIT_MS || 1000)
const PROMPT = readFileSync(join(DIR, 'prompt.md'), 'utf8')
const DAILY_RECAP_PROMPT = readFileSync(join(DIR, 'daily-recap.md'), 'utf8')
const MEMORY_FILE = join(DIR, 'memory.md')
const STATE_FILE = join(DIR, '.player-state.json')
const GAMES_DIR = join(DIR, 'games')
const MEMORY_MAX = 8000
const TZ = 'Asia/Shanghai'
const DAILY_HOUR = 0
const DAILY_MINUTE = 30

const log = (line) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${line}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (!TOKEN) {
  console.error('缺少 CELEST_AGENT_TOKEN')
  process.exit(1)
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

const saved = readJson(STATE_FILE, {})
let lastSavedGameId = saved.lastSavedGameId || saved.lastRecapGameId || null
let lastDailyRecapDate = saved.lastDailyRecapDate || null
let lastDailyAttemptAt = 0
let sessionId = null
let gameId = null
let seenTranscript = 0
let memory = readMemory()

function readMemory() {
  try {
    return readFileSync(MEMORY_FILE, 'utf8').slice(-MEMORY_MAX)
  } catch {
    return ''
  }
}

function writeMemory(text) {
  memory = text.slice(-MEMORY_MAX)
  writeFileSync(MEMORY_FILE, memory, { mode: 0o600 })
}

function persistState() {
  writeFileSync(STATE_FILE, JSON.stringify({ lastSavedGameId, lastDailyRecapDate }), { mode: 0o600 })
}

/** 北京时间 */
function localParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '00'
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')),
    minute: Number(get('minute')),
  }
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

/** 跑一次 headless；返回 { text, sessionId, usage } */
function runModel(prompt, useSession) {
  return new Promise((resolve, reject) => {
    const args = ['--profile', 'headless', '--approval-policy', 'never', '--json']
    if (useSession) args.push('--session-id', useSession)
    args.push('-')
    const child = spawn(DSH, args, { cwd: DIR, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })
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
      let sid = null
      let text = null
      let usage = null
      for (const line of out.split('\n')) {
        if (!line.trim()) continue
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        if (ev.type === 'session' && ev.sessionId) sid = ev.sessionId
        if (ev.type === 'final') { text = ev.text ?? ''; sid = ev.sessionId || sid }
        if (ev.usage) usage = ev.usage
      }
      if (code !== 0 || text === null) {
        reject(new Error(`dsh exit ${code}: ${(err || out).slice(-400)}`))
        return
      }
      resolve({ text, sessionId: sid, usage })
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

function fmtId(id) {
  return id ? String(id) : '(unknown)'
}

function buildPrompt(s) {
  const all = s.transcript || []
  // 有 session 时只喂“上次之后的新发言”，避免 prompt 越滚越大
  const fresh = sessionId ? all.slice(seenTranscript) : all
  const transcript = fresh
    .map((r) => `${r.seat}号[${fmtId(r.playerId)}]（第${r.round}轮 ${r.phase}）：${r.text}`)
    .join('\n') || '（没有新的公开发言）'
  const alive = (s.alive || [])
    .map((a) => `${a.seat}号[${fmtId(a.id)}]${a.self ? '（你）' : ''}`)
    .join('、')
  const deaths = (s.deaths || [])
    .map((d) => (d.votes === undefined
      ? `第${d.round}轮 ${d.seat}号出局`
      : `第${d.round}轮 ${d.seat}号出局（${d.votes}票）`))
    .join('；') || '暂无'
  const voteMode = s.voteMode === 'public' ? '公开票型' : s.voteMode === 'hidden' ? '隐藏票型' : '未知票型'
  const voteHint = s.voteMode === 'public'
    ? '公开票型：结算会公布谁投给了谁，投票时要考虑别人会如何解读你的票，以及票型会暴露什么阵营信息。'
    : s.voteMode === 'hidden'
      ? '隐藏票型：不公布票数和票型，可以更自由地按自己的判断投票，不必担心票型暴露。'
      : ''
  const rules = s.phase === 'speaking'
    ? '现在轮到你发言。用一句话描述你的词；系统会自动帮你 /过。'
    : '现在是投票阶段。从候选人里选一个座位号，或者弃票。'
  const memoryBlock = !sessionId && memory.trim()
    ? `以下是你之前几局总结的经验（可能过时，自行判断）：\n<memory>\n${memory}\n</memory>`
    : ''
  return PROMPT
    .replaceAll('{{seat}}', String(s.seat))
    .replaceAll('{{word}}', String(s.word))
    .replaceAll('{{round}}', String(s.round))
    .replaceAll('{{phase}}', String(s.phase))
    .replaceAll('{{alive}}', alive)
    .replaceAll('{{deaths}}', deaths)
    .replaceAll('{{transcript}}', transcript)
    .replaceAll('{{rules}}', rules)
    .replaceAll('{{candidates}}', (s.voteCandidates || []).join('、'))
    .replaceAll('{{voteMode}}', voteMode)
    .replaceAll('{{voteHint}}', voteHint)
    .replaceAll('{{memory}}', memoryBlock)
}

async function submit(s, action) {
  const send = (state) => api('/agent/act', {
    method: 'POST',
    body: JSON.stringify({ expectSeq: state.seq, ...action }),
  }).then((r) => r)
  try {
    return await send(s)
  } catch (err) {
    // 状态在模型思考期间变了（别人投票/超时），换最新 seq 重试一次
    if (!String(err.message).includes('409')) throw err
    const fresh = await api('/agent/state?since=0&wait=0')
    if (!fresh.inGame) throw err
    return send(fresh)
  }
}

async function act(s) {
  let action = null
  try {
    const started = Date.now()
    const res = await runModel(buildPrompt(s), sessionId)
    if (!sessionId && res.sessionId) {
      sessionId = res.sessionId
      log(`新 session：${sessionId}`)
    }
    seenTranscript = (s.transcript || []).length
    action = parseAction(res.text)
    log(`模型返回 ${Date.now() - started}ms${action ? '' : '（不是 JSON）'}`)
  } catch (err) {
    log(`模型调用失败：${err.message}`)
  }

  // 模型超时/出错时立刻用最新状态做保底动作，不再重试模型，避免拖过 60 秒窗口
  if (s.phase === 'speaking') {
    const say = action && typeof action.say === 'string' ? action.say.trim().slice(0, 200) : ''
    if (say) await submit(s, { type: 'say', text: say })
    const fresh = await api('/agent/state?since=0&wait=0')
    if (fresh.inGame && fresh.yourTurn && fresh.phase === 'speaking') {
      await submit(fresh, { type: 'pass' })
    }
    return
  }

  if (s.phase === 'voting') {
    const vote = action && Number.isInteger(action.vote) ? action.vote : null
    if (vote !== null) {
      await submit(s, { type: 'vote', seat: vote })
      return
    }
    const fresh = await api('/agent/state?since=0&wait=0')
    if (fresh.inGame && fresh.yourTurn && fresh.phase === 'voting') {
      await submit(fresh, { type: 'abstain' })
    }
  }
}

function saveGame(game) {
  const { date } = localParts()
  const dir = join(GAMES_DIR, date)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${game.gameId ?? Date.now()}.json`)
  writeFileSync(file, JSON.stringify(game, null, 2), { mode: 0o600 })
  lastSavedGameId = String(game.gameId ?? '')
  persistState()
  sessionId = null
  seenTranscript = 0
  gameId = null
  log(`已保存对局复盘：${file}`)
}

/** 今天之前（含昨天）尚未复盘的房间文件 */
function pendingGameFiles(today) {
  if (!existsSync(GAMES_DIR)) return []
  const dirs = readdirSync(GAMES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name) && d.name < today)
    .map((d) => d.name)
  const files = []
  for (const day of dirs) {
    for (const name of readdirSync(join(GAMES_DIR, day)).filter((f) => f.endsWith('.json'))) {
      files.push(join(GAMES_DIR, day, name))
    }
  }
  return files.sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs)
}

async function maybeDailyRecap() {
  const { date, hour, minute } = localParts()
  const passed = hour > DAILY_HOUR || (hour === DAILY_HOUR && minute >= DAILY_MINUTE)
  if (!passed || lastDailyRecapDate === date) return
  if (Date.now() - lastDailyAttemptAt < 60_000) return
  lastDailyAttemptAt = Date.now()

  const files = pendingGameFiles(date)
  if (files.length === 0) {
    lastDailyRecapDate = date
    persistState()
    return
  }
  const games = files.map((f) => readJson(f, null)).filter(Boolean)
  const prompt = DAILY_RECAP_PROMPT
    .replaceAll('{{date}}', date)
    .replaceAll('{{count}}', String(games.length))
    .replaceAll('{{games}}', JSON.stringify(games, null, 2))
    .replaceAll('{{memory}}', memory.trim() || '（暂无）')
  try {
    const res = await runModel(prompt, null)
    const parsed = parseAction(res.text)
    const next = typeof parsed?.memory === 'string' ? parsed.memory.trim() : ''
    if (!next) {
      log('日报复盘没有产出 memory，稍后重试')
      return
    }
    writeMemory(next)
    for (const file of files) {
      const dest = join(GAMES_DIR, 'archive', relative(GAMES_DIR, file))
      mkdirSync(dirname(dest), { recursive: true })
      renameSync(file, dest)
    }
    lastDailyRecapDate = date
    persistState()
    log(`日报复盘完成：${games.length} 局，memory ${memory.length} 字`)
  } catch (err) {
    log(`日报复盘失败：${err.message}`)
  }
}

async function main() {
  log(`supervisor 启动：${BASE}`)
  let since = 0
  for (;;) {
    try {
      const s = await api(`/agent/state?since=${since}&wait=${POLL_WAIT_MS}`)
      since = Number(s.seq || 0)

      if (!s.inGame) {
        if (s.lastGame && String(s.lastGame.gameId) !== lastSavedGameId) {
          saveGame(s.lastGame)
        }
        await maybeDailyRecap()
        await sleep(3000)
        continue
      }

      if (s.gameId && s.gameId !== gameId) {
        gameId = String(s.gameId)
        sessionId = null
        seenTranscript = 0
        memory = readMemory()
        log(`新的一局：${gameId}`)
      }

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
