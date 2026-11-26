#!/usr/bin/env node
/**
 * probe.mjs — 谁是卧底「QQ 群机器人能力验证」一次性探针（零依赖，Node >= 22）。
 *
 * 只回答 5 个问题，答案决定后续实现方式：
 *   ① 群聊被动回复（msg_id）是否会 @ 发送者 / 以引用形式展示
 *   ② 群聊按钮能否挂在纯文本消息上（文档示例只给了 markdown + keyboard）
 *   ③ INTERACTION_CREATE(type=11) 的字段与 3 秒应答，以及「指定用户可见」按钮对他人是否泄漏 visited_label
 *   ④ 群聊 markdown 里 <qqbot-at-user id="member_openid" /> 能否真正 @ 到人
 *   ⑤ 用群消息 msg_id 私聊回复发送者（要求好友关系）是否可行
 *
 * 用法：
 *   node spike/probe.mjs --env-file ../env-secrets.sh --list-groups
 *   node spike/probe.mjs --env-file ../env-secrets.sh [--group <group_openid>]
 *
 * 群内触发（必须 @机器人）：
 *   /probe        跑①~④，发 4 条测试消息（消耗同一个 msg_id 的 4/5 次回复额度）
 *   /probe-quote  只跑①④
 *   /probe-dm     只跑⑤（私聊回复）
 *   /probe-clean  撤回机器人本场发的消息（每个群最多记 20 条）
 *   /probe-help   打印说明
 *
 * 日志：控制台 + spike/logs/probe-<时间>.jsonl（原始事件，事后复盘用）。
 * 退出：Ctrl-C；退出前会打印各类事件的统计。
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const API_BASE = (process.env.QQ_API_BASE || 'https://api.bot.qq.com').replace(/\/+$/, '')
const LEGACY_BASE = 'https://api.sgroup.qq.com'
const TOKEN_HOSTS = [API_BASE, 'https://bots.qq.com']
const INTENT_GROUP_AND_C2C = 1 << 25
const INTENT_INTERACTION = 1 << 26

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const LOG_DIR = resolve(SCRIPT_DIR, 'logs')
const LOG_FILE = resolve(LOG_DIR, `probe-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`)

// ---------------------------------------------------------------- 基础工具

function loadEnvFile(file) {
  const text = readFileSync(file, 'utf8')
  const loaded = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    const key = m[1]
    let value = m[2].trim()
    const quoted = value.match(/^(['"])([\s\S]*)\1$/)
    if (quoted) value = quoted[2]
    else value = value.replace(/\s+#.*$/, '')
    if (process.env[key] === undefined) {
      process.env[key] = value
      loaded.push(key)
    }
  }
  return loaded
}

function parseArgs(argv = process.argv.slice(2)) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (!a.startsWith('--')) { args._.push(a); continue }
    const eq = a.indexOf('=')
    if (eq > 0) { args[a.slice(2, eq)] = a.slice(eq + 1); continue }
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) { args[key] = next; i += 1 }
    else args[key] = true
  }
  return args
}

const mask = (s) => (!s ? '(空)' : String(s).length <= 8 ? String(s) : `${String(s).slice(0, 4)}…${String(s).slice(-4)}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const now = () => new Date().toISOString().slice(11, 23)

function log(...parts) {
  console.log(`[${now()}]`, ...parts)
}

function record(kind, payload) {
  try {
    appendFileSync(LOG_FILE, `${JSON.stringify({ t: new Date().toISOString(), kind, payload })}\n`)
  } catch { /* 日志失败不致命 */ }
}

mkdirSync(LOG_DIR, { recursive: true })

// ---------------------------------------------------------------- OpenAPI

let tokenCache = null

async function getAccessToken(force = false) {
  if (!force && tokenCache && tokenCache.expiresAt - 60_000 > Date.now()) return tokenCache.token
  const appId = process.env.QQ_BOT_APP_ID || process.env.QQ_APP_ID
  const appSecret = process.env.QQ_BOT_APP_SECRET || process.env.QQ_APP_SECRET
  if (!appId || !appSecret) throw new Error('缺少 QQ_BOT_APP_ID / QQ_BOT_APP_SECRET')

  const errors = []
  for (const host of TOKEN_HOSTS) {
    try {
      const res = await fetch(`${host}/app/getAppAccessToken`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId, clientSecret: appSecret }),
        signal: AbortSignal.timeout(15_000),
      })
      const json = await res.json().catch(() => null)
      if (json?.access_token) {
        const expiresIn = Number(json.expires_in) || 7200
        tokenCache = { token: json.access_token, expiresAt: Date.now() + expiresIn * 1000 }
        log(`token 获取成功（${host}，有效期 ${expiresIn}s）`)
        return tokenCache.token
      }
      errors.push(`${host} → HTTP ${res.status} ${JSON.stringify(json)?.slice(0, 200)}`)
    } catch (err) {
      errors.push(`${host} → ${err.message}`)
    }
  }
  throw new Error(`获取 token 失败：\n  ${errors.join('\n  ')}`)
}

async function api(path, { method = 'GET', body, retry = 2 } = {}) {
  const token = await getAccessToken()
  let last = null
  for (let attempt = 0; attempt <= retry; attempt += 1) {
    for (const base of [API_BASE, LEGACY_BASE]) {
      try {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: { Authorization: `QQBot ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        })
        const text = await res.text()
        let json = null
        try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
        const errCode = json?.err_code
        const ok = res.ok && (errCode === undefined || errCode === 0)
        last = { ok, status: res.status, json, text, base, path }
        record('api', { method, path, req: body, res: { status: res.status, json: json ?? text.slice(0, 500) } })
        if (ok) return last
        // 认证类错误直接抛出，不重试
        if (res.status === 401 || res.status === 403) return last
      } catch (err) {
        last = { ok: false, status: 0, json: null, text: err.message, base, path }
        record('api-error', { method, path, error: err.message })
      }
    }
    if (attempt < retry) await sleep(800 * (attempt + 1))
  }
  return last
}

async function getGateway() {
  const r = await api('/gateway/bot')
  if (r?.ok && r.json?.url) return { url: r.json.url, shards: Number(r.json.shards) || 1 }
  const fallback = `wss://${new URL(API_BASE).host}/websocket`
  log(`/gateway/bot 异常（${r?.json?.message || r?.text}），回退默认网关 ${fallback}`)
  return { url: fallback, shards: 1 }
}

// ---------------------------------------------------------------- 消息构造

const AT_TAG = (memberOpenid) => `<qqbot-at-user id="${memberOpenid}" />`

function keyboardSelfFirst(selfOpenid) {
  return {
    content: {
      rows: [
        {
          buttons: [
            {
              id: 'btn_owner',
              render_data: { label: '只有你能点', visited_label: '你已点过', style: 1 },
              action: {
                type: 1,
                permission: { type: 0, specify_user_ids: [selfOpenid] },
                data: 'probe:owner',
                unsupport_tips: '当前版本不支持按钮',
              },
            },
            {
              id: 'btn_everyone',
              render_data: { label: '所有人可点', visited_label: '已点', style: 4 },
              action: {
                type: 1,
                permission: { type: 2 },
                data: 'probe:everyone',
                unsupport_tips: '当前版本不支持按钮',
              },
            },
          ],
        },
        {
          buttons: [
            {
              id: 'btn_cmd',
              render_data: { label: '指令按钮', style: 3 },
              action: { type: 2, permission: { type: 2 }, data: '/probe-quote' },
            },
          ],
        },
      ],
    },
  }
}

function buildMessages(groupOpenid, memberOpenid, msgId, seqStart, scope) {
  let seq = seqStart
  const messages = []

  if (scope === 'full' || scope === 'quote') {
    // ① 纯文本被动回复：观察是否引用/是否 @
    messages.push({
      label: '① 纯文本被动回复',
      body: {
        msg_type: 0,
        content: '① 这是纯文本被动回复（无 at、无 markdown）。请观察：是否显示为“回复你的消息”？有没有 @你？',
        msg_id: msgId,
        msg_seq: seq++,
      },
    })
  }

  if (scope === 'full' || scope === 'quote') {
    // ④ markdown + @ 标签
    messages.push({
      label: '④ markdown + @ 标签',
      body: {
        msg_type: 2,
        markdown: {
          content: `④ markdown 消息里的真 @ 测试：${AT_TAG(memberOpenid)} 如果你看到蓝色 @ 标签，说明群聊 @ 可用。\n\n（这条同时验证自定义 markdown 是否已对本机器人开放）`,
        },
        msg_id: msgId,
        msg_seq: seq++,
      },
    })
  }

  if (scope === 'full') {
    // ② markdown + 按钮（官方示例形态）
    messages.push({
      label: '② markdown + 按钮',
      body: {
        msg_type: 2,
        markdown: { content: '② **markdown + 按钮**：点「只有你能点」应只有触发者能点；请用另一个号观察这个按钮是变灰、隐藏，还是仍显示「你已点过」。' },
        keyboard: keyboardSelfFirst(memberOpenid),
        msg_id: msgId,
        msg_seq: seq++,
      },
    })
    // ③ 纯文本 + 按钮（文档未示例，需验证）
    messages.push({
      label: '③ 纯文本 + 按钮',
      body: {
        msg_type: 0,
        content: '③ 纯文本 + 按钮：如果你能看到「只有你能点 / 所有人可点」，说明按钮不强制 markdown；否则会报错或按钮被忽略。',
        keyboard: keyboardSelfFirst(memberOpenid),
        msg_id: msgId,
        msg_seq: seq++,
      },
    })
  }

  return messages
}

const sentByGroup = new Map() // groupOpenid -> [{ id, label }]

async function sendGroup(groupOpenid, body, label) {
  const r = await api(`/v2/groups/${encodeURIComponent(groupOpenid)}/messages`, { method: 'POST', body })
  const id = r?.json?.id
  if (r?.ok) {
    log(`   ✔ ${label} 发送成功 id=${id ?? '(无)'}`)
    if (id) {
      const list = sentByGroup.get(groupOpenid) || []
      list.push({ id, label })
      sentByGroup.set(groupOpenid, list.slice(-20))
    }
  } else {
    log(`   ✘ ${label} 失败：status=${r?.status} err_code=${r?.json?.err_code} ${r?.json?.message ?? r?.text ?? ''}`)
  }
  return r
}

async function handleProbe(d, scope) {
  const groupOpenid = d.group_openid
  const memberOpenid = d.author?.member_openid
  const msgId = d.id
  if (!groupOpenid || !memberOpenid) { log('事件缺 group_openid / member_openid，跳过'); return }
  if (probeGroup && groupOpenid !== probeGroup) { log(`非指定群（${mask(groupOpenid)}），忽略`); return }

  log(`收到指令：${scope}（群 ${mask(groupOpenid)}，成员 ${mask(memberOpenid)}，msg_id=${mask(msgId)}）`)
  for (const m of buildMessages(groupOpenid, memberOpenid, msgId, 1, scope)) {
    await sendGroup(groupOpenid, m.body, m.label)
    await sleep(500)
  }
}

const ID_WORDS = ['苹果', '香蕉', '橙子', '葡萄', '西瓜', '草莓', '桃子', '雪梨', '芒果', '柠檬']

async function handleIdentity(d) {
  const groupOpenid = d?.group_openid
  const members = [...recentMembers.entries()].slice(-10)
  if (!groupOpenid) return
  if (members.length < 2) {
    log(`/probe-id 需要至少 2 个最近发过言的成员，目前 ${members.length} 个；先在群里随便说两句再触发`)
    await sendGroup(groupOpenid, { msg_type: 0, content: `目前只收集到 ${members.length} 个最近发言成员，至少需要 2 个。`, msg_id: d.id, msg_seq: 1 }, '提示')
    return
  }
  const rows = []
  const lines = []
  for (let i = 0; i < members.length; i += 5) {
    const slice = members.slice(i, i + 5)
    rows.push({
      buttons: slice.map(([openid], j) => {
        const n = i + j
        return {
          id: `id_btn_${n}`,
          render_data: { label: String(n + 1), visited_label: `词:${ID_WORDS[n % ID_WORDS.length]}`, style: 1 },
          action: {
            type: 1,
            permission: { type: 0, specify_user_ids: [openid] },
            data: `probe:id:${n}`,
          },
        }
      }),
    })
  }
  for (const [n, [openid]] of members.entries()) {
    lines.push(`${n + 1}号：${AT_TAG(openid)}`)
  }
  log(`发送身份按钮测试：${members.length} 个成员、${rows.length} 行`)
  await sendGroup(groupOpenid, {
    msg_type: 2,
    markdown: { content: `**身份按钮测试**\n\n${lines.join('\n')}\n\n各自点自己编号的按钮查看身份。` },
    keyboard: { content: { rows } },
    msg_id: d.id,
    msg_seq: 1,
  }, '身份按钮(每人一个)')
}

async function handleLayout(d, count) {
  const groupOpenid = d?.group_openid
  if (!groupOpenid) return
  const rows = []
  for (let i = 0; i < count; i += 5) {
    const row = []
    for (let n = i; n < Math.min(i + 5, count); n += 1) {
      row.push({
        id: `lay_${n}`,
        render_data: { label: String(n + 1), style: 1 },
        action: { type: 1, permission: { type: 2 }, data: `probe:layout:${n}` },
      })
    }
    rows.push({ buttons: row })
  }
  log(`发送布局测试：${count} 个按钮、${rows.length} 行`)
  await sendGroup(groupOpenid, {
    msg_type: 2,
    markdown: { content: `**布局测试：${count} 个按钮 / ${rows.length} 行**，点任意一个能看到编号即可。` },
    keyboard: { content: { rows } },
    msg_id: d.id,
    msg_seq: 1,
  }, `布局测试(${count} 按钮)`)
}

async function handleDm(d) {
  const groupOpenid = d.group_openid
  const memberOpenid = d.author?.member_openid
  if (!groupOpenid || !memberOpenid) return
  log(`收到 /probe-dm，尝试用群 msg_id 私聊回复 ${mask(memberOpenid)}`)
  const r = await api(`/v2/users/${encodeURIComponent(memberOpenid)}/messages`, {
    method: 'POST',
    body: { msg_type: 0, content: '⑤ 私聊回复测试：如果你在私聊里看到这条，说明“群消息 msg_id + 好友关系”这条路可行。', msg_id: d.id, msg_seq: 1 },
  })
  if (r?.ok) log('   ✔ 私聊发送成功')
  else log(`   ✘ 私聊失败：err_code=${r?.json?.err_code} ${r?.json?.message ?? r?.text ?? ''}（40054004 = 无好友关系）`)
}

async function handleClean(d) {
  const groupOpenid = d.group_openid
  const list = sentByGroup.get(groupOpenid) || []
  log(`撤回机器人本场消息 ${list.length} 条`)
  for (const item of list.reverse()) {
    const r = await api(`/v2/groups/${encodeURIComponent(groupOpenid)}/messages/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
    log(`   ${r?.ok ? '✔' : '✘'} ${item.label} ${item.id}`)
    await sleep(300)
  }
  sentByGroup.set(groupOpenid, [])
}

// ---------------------------------------------------------------- 群消息

// 全量消息模式下，@机器人 的表现是 content 里带 <@机器人member_openid>。
// 首次收到「@ + /probe」时把那个 id 记成机器人的 member_openid，之后只认它。
let botMemberId = process.env.QQ_BOT_MEMBER_OPENID || null
const recentMembers = new Map() // member_openid -> 昵称（全量消息模式下自动收集）

function splitMentions(content) {
  const ids = []
  let rest = String(content || '')
  const re = /^\s*<@!?([A-Za-z0-9_-]+)>\s*/
  for (;;) {
    const m = re.exec(rest)
    if (!m) break
    ids.push(m[1])
    rest = rest.slice(m[0].length)
  }
  return { ids, rest: rest.trim() }
}

function handleGroupMessage(eventName, d) {
  if (d?.author?.bot) return
  const { ids, rest } = splitMentions(d?.content)
  if (ids.length > 0 && !botMemberId && /^\/probe/.test(rest)) {
    botMemberId = ids[0]
    log(`学习到机器人 member_openid=${botMemberId}（之后只认这个 @）`)
  }
  if (d?.author?.member_openid && d?.author?.bot !== true) {
    recentMembers.set(d.author.member_openid, d.author.member_nickname || d.author.username || '')
    if (recentMembers.size > 50) recentMembers.delete(recentMembers.keys().next().value)
  }
  const atBot = eventName === 'GROUP_AT_MESSAGE_CREATE' || !botMemberId || ids.includes(botMemberId)
  log(`  正文="${rest}"，@=${ids.map(mask).join(',') || '无'}，视为@机器人=${atBot}`)

  if (!rest.startsWith('/probe')) return
  if (!atBot) { log('  这条 @ 的不是机器人，忽略'); return }
  if (rest.startsWith('/probe-help')) { log('  /probe、/probe-id、/probe-quote、/probe-dm、/probe-clean'); return }
  if (rest.startsWith('/probe-clean')) { handleClean(d).catch((e) => log('clean 失败', e.message)); return }
  if (rest.startsWith('/probe-dm')) { handleDm(d).catch((e) => log('dm 失败', e.message)); return }
  if (rest.startsWith('/probe-layout')) {
    const n = Math.max(1, Math.min(20, Number(rest.split(/\s+/)[1]) || 10))
    handleLayout(d, n).catch((e) => log('layout 失败', e.message))
    return
  }
  if (rest.startsWith('/probe-id')) { handleIdentity(d).catch((e) => log('id 失败', e.message)); return }
  if (rest.startsWith('/probe-quote')) { handleProbe(d, 'quote').catch((e) => log('probe 失败', e.message)); return }
  handleProbe(d, 'full').catch((e) => log('probe 失败', e.message))
}

// ---------------------------------------------------------------- 网关

const stats = { dispatch: {}, interaction: 0, interactionAnswered: 0, latency: [] }

function onDispatch(eventName, d, rootEventId) {
  stats.dispatch[eventName] = (stats.dispatch[eventName] || 0) + 1
  const brief = { GROUP_AT_MESSAGE_CREATE: d?.content, GROUP_MESSAGE_CREATE: d?.content, INTERACTION_CREATE: d?.data?.resolved?.button_data }
  log(`⇩ ${eventName}`, brief[brief ? Object.keys(brief)[0] : ''] ?? '')
  record('dispatch', { eventName, rootEventId, d })

  if (eventName === 'GROUP_AT_MESSAGE_CREATE' || eventName === 'GROUP_MESSAGE_CREATE') {
    handleGroupMessage(eventName, d)
    return
  }

  if (eventName === 'INTERACTION_CREATE') {
    const receivedAt = Date.now()
    if (d?.type !== 11) { log('  非按钮互动，忽略'); return }
    stats.interaction += 1
    log(`  按钮点击：button_id=${d?.data?.resolved?.button_id} data=${d?.data?.resolved?.button_data} 操作人=${mask(d?.group_member_openid)}`)
    // 必须 3 秒内应答
    api(`/interactions/${encodeURIComponent(d.id)}`, { method: 'PUT', body: { code: 0 } })
      .then((r) => {
        stats.interactionAnswered += 1
        const cost = Date.now() - receivedAt
        stats.latency.push(cost)
        log(`  ✔ 互动应答 code=0，耗时 ${cost}ms（err_code=${r?.json?.err_code ?? 0}）`)
        // event_id 与 msg_seq 互斥；且官方说的“事件最外层的 id”是网关包体 root id，不一定是 d.id
        return replyInteraction(d, rootEventId)
      })
      .catch((e) => log('互动处理失败', e.message))
  }
}

async function replyInteraction(d, rootEventId) {
  const content = `收到点击：${d?.data?.resolved?.button_data || d?.data?.resolved?.button_id || '(无 data)'}`
  const variants = []
  if (rootEventId) variants.push([`event_id=root(${String(rootEventId).slice(0, 28)}…)`, rootEventId])
  variants.push(['event_id=d.id', d.id])
  if (rootEventId && String(rootEventId).includes(':')) {
    variants.push(['event_id=root 去前缀', String(rootEventId).slice(String(rootEventId).indexOf(':') + 1)])
  }
  for (const [label, id] of variants) {
    const r = await sendGroup(d.group_openid, { msg_type: 0, content, event_id: id }, `按钮后回复(${label})`)
    if (r?.ok) return true
  }
  return false
}

function connectGateway({ url, intents }) {
  return new Promise((resolveDone) => {
    const ws = new WebSocket(url)
    let heartbeatTimer = null
    let seq = null

    ws.onopen = () => log('网关已连接，发送 identify')
    ws.onmessage = (ev) => {
      let payload
      try { payload = JSON.parse(ev.data) } catch { return }
      const { op, d, s, t } = payload
      if (s !== undefined && s !== null) seq = s

      switch (op) {
        case 10: {
          const interval = d?.heartbeat_interval || 30000
          log(`hello：心跳 ${interval}ms`)
          const beat = () => {
            try { ws.send(JSON.stringify({ op: 1, d: seq })) } catch { /* ignore */ }
          }
          beat()
          heartbeatTimer = setInterval(beat, interval)
          ws.send(JSON.stringify({ op: 2, d: { token: `QQBot ${tokenCache.token}`, intents, shard: [0, 1], properties: {} } }))
          break
        }
        case 0:
          if (t) onDispatch(t, d, payload.id)
          break
        case 11:
          // 心跳 ACK
          break
        case 7:
          log('服务端要求重连')
          ws.close()
          break
        case 9:
          log(`invalid session：${JSON.stringify(d)}（intent 无权限时会是 4014）`)
          ws.close()
          break
        case 1:
          log('服务端心跳请求，立即心跳')
          break
        default:
          break
      }
    }
    ws.onerror = (e) => log('网关错误', e?.message || '')
    ws.onclose = (e) => {
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      log(`网关关闭 code=${e?.code} reason=${e?.reason || ''}`)
      resolveDone(e?.code)
    }
  })
}

// ---------------------------------------------------------------- 主流程

const args = parseArgs()
if (typeof args['env-file'] === 'string') {
  const loaded = loadEnvFile(args['env-file'])
  log(`从 ${args['env-file']} 载入：${loaded.join(', ') || '(无新变量)'}`)
}
if (args.help || args.h) {
  console.log('用法：node spike/probe.mjs --env-file ../env-secrets.sh [--list-groups] [--group <openid>] [--no-interaction]')
  process.exit(0)
}

const probeGroup = typeof args.group === 'string' ? args.group : null
const intents = args['no-interaction'] ? INTENT_GROUP_AND_C2C : INTENT_GROUP_AND_C2C | INTENT_INTERACTION

async function listGroups() {
  const raw = process.env.QQ_GROUP_OPENID || process.env.QQ_GROUP_OPENIDS || ''
  const ids = String(raw).split(/[\s,;，；]+/).map((s) => s.trim()).filter(Boolean)
  if (!ids.length) { log('没有配置 QQ_GROUP_OPENID'); return }
  for (const id of ids) {
    const r = await api(`/v2/groups/${encodeURIComponent(id)}/info`)
    const name = r?.json?.group_name || r?.json?.groupName || '(查不到名字)'
    const num = r?.json?.group_member_num ?? '?'
    console.log(`${id}  ${name}  ${num} 人`)
  }
}

if (args['list-groups']) {
  await listGroups()
  process.exit(0)
}

process.on('SIGINT', () => {
  log('退出。统计：', JSON.stringify(stats))
  record('summary', stats)
  process.exit(0)
})

log(`启动探针，intents=${intents}（group=${INTENT_GROUP_AND_C2C}, interaction=${INTENT_INTERACTION}）日志=${LOG_FILE}`)
if (probeGroup) log(`只响应群 ${probeGroup}`)

await getAccessToken()

for (let attempt = 1; ; attempt += 1) {
  const gw = await getGateway()
  const code = await connectGateway({ url: gw.url, intents })
  log(`网关断开（code=${code}），${Math.min(30, 3 * attempt)}s 后重连`)
  await sleep(Math.min(30_000, 3000 * attempt))

  // 每 5 次重连刷新一次 token / 网关地址
  if (attempt % 5 === 0) {
    await getAccessToken(true).catch(() => {})
  }
}
