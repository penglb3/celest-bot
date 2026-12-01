import { GameRoom, isPlaceholderName, type Button, type OutMessage, type RoomCtx } from '../core/room.ts'
import { HELP_URL } from '../config.ts'
import type { AgentHost } from '../agent/api.ts'
import { splitMentions } from './text.ts'
import type { QQApi, MessageBody } from '../qq/api.ts'
import { buildKeyboard } from '../qq/keyboard.ts'

interface GroupAuthor {
  member_openid?: string
  member_nickname?: string
  bot?: boolean
}

interface InteractionData {
  id?: string
  type?: number
  data?: { resolved?: { button_data?: string; button_id?: string } }
  group_openid?: string
  group_member_openid?: string
}

export interface ServiceOptions {
  log?: (line: string) => void
}

const COMMANDS = ['谁是卧底', '加入肥鱼', '踢出肥鱼', '加入', '退出', '开始', '结束', '过', '帮助', '发言记录', '补发身份'] as const

/** 把网关事件翻译成房间动作，并把房间要发的东西按顺序发到群里 */
export class UndercoverService implements AgentHost {
  private readonly api: QQApi
  private readonly log: (line: string) => void
  private readonly rooms = new Map<string, GameRoom>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly replyCount = new Map<string, number>()
  private readonly lastMsgId = new Map<string, string>()
  private readonly names = new Map<string, Map<string, string>>()
  private readonly groupModes = new Map<string, 'full' | 'at'>()
  private readonly agentEnabled = process.env.CELEST_AGENT_ENABLED === '1'
  private readonly agentName = process.env.CELEST_AGENT_NAME || '大肥鱼'
  private readonly agentToken = process.env.CELEST_AGENT_TOKEN || ''
  /** 只有这些群允许 /加入肥鱼（按群放通，后续每个群可以配不同 API key） */
  private readonly agentGroups = new Set(
    (process.env.CELEST_AGENT_GROUPS ?? '').split(/[\s,;]+/).filter(Boolean),
  )
  private readonly agentActionTimes: number[] = []
  /** 上一局结束后的复盘数据，等 AI 取走；新一局开始时清空 */
  private agentRecap: { seq: number; game: Record<string, unknown> } | null = null
  private readonly memberNameCache = new Map<string, string>()
  private botOpenid = process.env.CELEST_BOT_OPENID ?? ''
  private readonly allowedGroups = new Set(
    (process.env.CELEST_GROUPS ?? '').split(/[\s,;]+/).filter(Boolean),
  )
  private seqCounter = 1
  private activeSends = 0

  constructor(api: QQApi, options: ServiceOptions = {}) {
    this.api = api
    this.log = options.log ?? ((line) => console.log(`[bot] ${line}`))
  }

  // ---------------------------------------------------------------- 事件入口

  onDispatch(eventName: string, d: Record<string, unknown>, rootEventId?: string): void {
    if (eventName === 'READY') {
      this.log('READY，开始接收事件')
      return
    }
    if (eventName === 'GROUP_AT_MESSAGE_CREATE' || eventName === 'GROUP_MESSAGE_CREATE') {
      this.onGroupMessage(d, eventName)
      return
    }
    if (eventName === 'INTERACTION_CREATE') {
      this.onInteraction(d as unknown as InteractionData, rootEventId)
    }
  }

  private onGroupMessage(d: Record<string, unknown>, eventName: string): void {
    const author = (d.author ?? {}) as GroupAuthor
    if (author.bot === true) return
    const group = String(d.group_openid ?? '')
    const openid = String(author.member_openid ?? '')
    const msgId = String(d.id ?? '')
    if (!group || !openid || !msgId) return

    if (!this.allowed(group)) return
    if (!this.names.has(group)) this.names.set(group, new Map())
    this.names.get(group)?.set(openid, author.member_nickname || `玩家${openid.slice(-4)}`)
    this.lastMsgId.set(group, msgId)
    this.log(`[群 ${mask(group)}] ${author.member_nickname ?? mask(openid)}: ${String(d.content ?? '').slice(0, 60)}`)
    const room = this.rooms.get(group)
    if (room) room.lastMsgId = msgId

    const { ids, rest } = splitMentions(String(d.content ?? ''))
    if (!this.botOpenid && ids.length > 0 && rest.startsWith('/')) {
      this.botOpenid = ids[0] ?? ''
      this.log(`记录机器人 member_openid=${mask(this.botOpenid)}`)
    }
    // GROUP_AT_MESSAGE_CREATE 本身就是“@了机器人”，非全量模式下 content 里可能不带 @ 令牌
    const atBot = eventName === 'GROUP_AT_MESSAGE_CREATE'
      || (this.botOpenid ? ids.includes(this.botOpenid) : ids.length > 0)
    const command = rest.replace(/^\//, '').trim()
    const isCommand = COMMANDS.some((c) => command.startsWith(c))

    if (isCommand && atBot) {
      this.handleCommand(group, openid, author.member_nickname || `玩家${openid.slice(-4)}`, command, msgId)
      return
    }

    if (room) {
      const player = room.byOpenid(openid)
      if (player) {
        const nickname = author.member_nickname
        if (nickname) room.rename(openid, nickname)
        room.recordSpeech(openid, rest)
        room.noteActivity(openid)
        if (room.phase === 'speaking' && !atBot && rest.trim() === '过') {
          room.promptPass(openid, msgId)
        }
      }
    }
    this.cleanupIfEnded(group)
  }

  private handleCommand(group: string, openid: string, nickname: string, command: string, msgId: string): void {
    if (command.startsWith('帮助')) {
      const helpButton: Button = { id: 'help_doc', label: '打开帮助文档', url: HELP_URL, style: 1 }
      this.enqueue(group, () => this.deliver(group, {
        type: 'markdown',
        replyTo: msgId,
        buttons: [helpButton],
        content: [
          '/谁是卧底 —— 开一局（你成为房主；已有房间时视同加入）',
          '/加入 —— 加入当前房间',
          '/退出 —— 加入阶段退出（房主退出会转让）',
          '/开始 —— 房主提前开始（4 人起）',
          '/过 —— 发言阶段表示说完了（自由发言也必须过）',
          '/发言记录 3 —— 查看 3 号本局发言（房主需开启「记录」）',
          '/结束 —— 房主强制结束',
          '配置与投票都用消息里的按钮。',
        ].join('\n'),
      }))
      return
    }

    if (command.startsWith('谁是卧底')) {
      const existing = this.rooms.get(group)
      if (existing && existing.phase !== 'ended') {
        // 已有房间时，再发 /谁是卧底 视同 /加入（两人同时开局时省一步）
        existing.join(openid, nickname, msgId)
        this.log(`已有房间，${nickname} 的 /谁是卧底 转为加入`)
        return
      }
      const room = new GameRoom(group, this.makeCtx(group))
      this.agentRecap = null
      this.rooms.set(group, room)
      room.open({ openid, nickname }, msgId)
      return
    }

    const room = this.rooms.get(group)
    if (!room) {
      this.enqueue(group, () => this.deliver(group, { type: 'text', replyTo: msgId, content: '当前没有进行中的游戏，发 /谁是卧底 开一局。' }))
      return
    }

    // 指令本身也算“有操作”：解除挂机、刷新昵称
    room.rename(openid, nickname)
    room.noteActivity(openid)

    if (command.startsWith('补发身份')) {
      room.reissueIdentity(openid, msgId)
      return
    }

    if (command.startsWith('发言记录')) {
      const seat = Number(command.replace(/^发言记录\s*/, ''))
      if (!Number.isInteger(seat) || seat <= 0) {
        this.hintTo(group, openid, '用法：@机器人 /发言记录 3（查看 3 号的发言）', msgId)
        return
      }
      if (!room.settings.recordHistory) {
        this.hintTo(group, openid, '本局没有开启发言记录，房主可在开局前点「记录」按钮开启。', msgId)
        return
      }
      const data = room.getHistory(seat)
      if (!data) {
        this.hintTo(group, openid, `没有 ${seat} 号这名玩家。`, msgId)
        return
      }
      const who = isPlaceholderName(data.player.nickname) ? `${seat}号` : `${seat}号 ${data.player.nickname}`
      const body = data.items.length === 0
        ? `${who} 还没有发言记录。`
        : data.items.map((h) => `第${h.round}轮 ${h.phase}：${h.text}`).join('\n')
      this.enqueue(group, () => this.deliver(group, {
        type: 'markdown',
        replyTo: msgId,
        content: `**${who} 的发言（共 ${data.items.length} 条）**\n\n${body}`,
      }))
      return
    }

    if (command.startsWith('踢出肥鱼')) {
      if (!this.agentGroups.has(group)) {
        this.hintTo(group, openid, '本群还没有开通 AI 玩家。', msgId)
        return
      }
      if (openid !== room.hostOpenid) {
        this.hintTo(group, openid, '只有房主能踢出大肥鱼。', msgId)
        return
      }
      if (!room.removeAgent()) {
        this.hintTo(group, openid, room.phase === 'joining' ? '本局没有大肥鱼。' : '开局后不能踢出大肥鱼。', msgId)
        return
      }
      this.log(`AI 玩家被踢出（${mask(group)}）`)
      return
    }

    if (command.startsWith('加入肥鱼')) {
      if (!this.agentEnabled || !this.agentToken) {
        this.hintTo(group, openid, 'AI 玩家未启用（缺少 CELEST_AGENT_TOKEN）。', msgId)
        return
      }
      if (!this.agentGroups.has(group)) {
        this.hintTo(group, openid, '本群还没有开通 AI 玩家。', msgId)
        return
      }
      if (openid !== room.hostOpenid) {
        this.hintTo(group, openid, '只有房主能叫大肥鱼上车。', msgId)
        return
      }
      if (room.phase !== 'joining') {
        this.hintTo(group, openid, '只有加入阶段才能叫大肥鱼上车。', msgId)
        return
      }
      if (room.agentPlayer) {
        this.hintTo(group, openid, '本局已经有一只大肥鱼了。', msgId)
        return
      }
      const added = room.addAgent(this.agentName)
      if (!added) {
        this.hintTo(group, openid, '房间满了，大肥鱼上不了车。', msgId)
        return
      }
      this.agentRecap = null
      this.log(`AI 玩家加入：${this.agentName}（${mask(group)}）`)
      return
    }

    if (command.startsWith('加入')) room.join(openid, nickname, msgId)
    else if (command.startsWith('退出')) room.leave(openid, msgId)
    else if (command.startsWith('开始')) room.startByHost(openid, msgId)
    else if (command.startsWith('结束')) room.forceEnd(openid, msgId)
    else if (command.startsWith('过')) room.pass(openid, msgId)
    this.log(`指令 ${command}（${nickname}）`)
    this.cleanupIfEnded(group)
  }

  private onInteraction(d: InteractionData, rootEventId?: string): void {
    if (d.type !== 11) return
    const group = String(d.group_openid ?? '')
    const openid = String(d.group_member_openid ?? '')
    const buttonData = String(d.data?.resolved?.button_data ?? '')
    const interactionId = String(d.id ?? '')

    // 3 秒内必须应答：先 fire-and-forget，再做业务
    if (interactionId) {
      void this.api.ackInteraction(interactionId).then((r) => {
        if (!r.ok) this.log(`互动应答失败：${r.errors.join('; ')}`)
      })
    }
    if (!group || !openid || !buttonData || !this.allowed(group)) return

    const room = this.rooms.get(group)
    if (!room) {
      this.enqueue(group, () => this.deliver(group, { type: 'text', eventId: rootEventId, content: '这局已经结束了。' }))
      return
    }

    this.log(`按钮 ${buttonData}（${mask(openid)}）`)
    if (buttonData === 'join') {
      void this.joinByButton(group, openid, rootEventId)
    } else if (buttonData.startsWith('theme:')) {
      room.setTheme(openid, buttonData.slice(6), rootEventId)
    } else if (buttonData.startsWith('cfg:')) {
      room.toggleConfig(openid, buttonData.slice(4), rootEventId)
    } else if (buttonData === 'pass' || buttonData.startsWith('pass:')) {
      // 「确认过」按钮：老消息里可能是 pass，新消息是 pass:<round>
      room.confirmPass(openid, buttonData.includes(':') ? buttonData.slice(5) : String(room.round), rootEventId)
    } else if (buttonData.startsWith('vote:')) {
      const seat = Number(buttonData.slice(5))
      if (Number.isFinite(seat)) room.castVote(openid, seat, rootEventId)
    } else if (buttonData.startsWith('id:')) {
      const seat = Number(buttonData.slice(3))
      const player = room.bySeat(seat)
      if (player && player.openid !== openid) {
        this.enqueue(group, () => this.deliver(group, { type: 'text', eventId: rootEventId, content: '这不是你的身份按钮。' }))
      }
      // 点了自己的：只应答；词通过按钮的 visited_label 展示
    }
    this.cleanupIfEnded(group)
  }

  // ---------------------------------------------------------------- 发送

  private makeCtx(group: string): RoomCtx {
    return {
      now: () => Date.now(),
      send: (msg: OutMessage) => {
        this.enqueue(group, () => this.deliver(group, msg))
      },
      schedule: (fn: () => void, ms: number) => {
        const prev = this.timers.get(group)
        if (prev) clearTimeout(prev)
        this.timers.set(group, setTimeout(() => {
          try {
            fn()
          } finally {
            this.cleanupIfEnded(group)
          }
        }, ms))
      },
      cancel: () => {
        const prev = this.timers.get(group)
        if (prev) clearTimeout(prev)
        this.timers.delete(group)
      },
    }
  }

  private enqueue(group: string, task: () => Promise<void>): void {
    const prev = this.queues.get(group) ?? Promise.resolve()
    const next = prev.then(task).catch((err: unknown) => {
      this.log(`发送失败：${(err as Error).message}`)
    })
    this.queues.set(group, next)
  }

  private bodyOf(msg: OutMessage): MessageBody {
    if (msg.type === 'text') return { msg_type: 0, content: msg.content }
    const keyboard = msg.buttons ? buildKeyboard(msg.buttons) : undefined
    return { msg_type: 2, markdown: { content: msg.content }, ...(keyboard ? { keyboard } : {}) }
  }

  private async deliver(group: string, msg: OutMessage): Promise<void> {
    if (msg.type === 'markdown' && msg.content.includes('（AI）：')) {
      this.log(`AI 发言发送：${msg.content.slice(0, 80)}`)
    }
    const body = this.bodyOf(msg)
    const anchor = msg.replyTo ?? this.lastMsgId.get(group)
    const used = anchor ? (this.replyCount.get(anchor) ?? 0) : 99

    if (msg.eventId) {
      const r = await this.api.sendGroup(group, { ...body, event_id: msg.eventId })
      if (r.ok) {
        this.log(`按钮回复成功（event_id）`)
        return
      }
      this.log(`按钮回复失败（${r.errors.join('; ')}），改主动消息`)
    } else if (anchor && used < 4) {
      const seq = used + 1
      const r = await this.api.sendGroup(group, { ...body, msg_id: anchor, msg_seq: seq })
      if (r.ok) {
        this.replyCount.set(anchor, seq)
        if (this.replyCount.size > 1000) this.replyCount.clear()
        return
      }
      this.log(`被动回复失败（${r.errors.join('; ')}），改主动消息`)
    } else if (anchor) {
      this.log(`同一个 msg_id 已回复 ${used} 次，被动额度用尽，改主动消息`)
    }

    this.activeSends += 1
    this.log(`发送主动消息 #${this.activeSends}（群 ${mask(group)}）`)
    const r = await this.api.sendGroup(group, { ...body, msg_seq: this.nextSeq() })
    if (!r.ok) this.log(`主动消息发送失败：${r.errors.join('; ')}`)
  }

  private nextSeq(): number {
    this.seqCounter = (this.seqCounter % 2_000_000_000) + 1
    return this.seqCounter
  }

  /** 点「加入」按钮：互动事件里没有昵称，先查群成员信息，查不到再退回缓存/占位名 */
  private async joinByButton(group: string, openid: string, eventId?: string): Promise<void> {
    const room = this.rooms.get(group)
    if (!room) {
      this.enqueue(group, () => this.deliver(group, { type: 'text', eventId, content: '当前没有进行中的游戏，发 @机器人 /谁是卧底 开一局。' }))
      return
    }
    const cacheKey = `${group}:${openid}`
    let name = this.names.get(group)?.get(openid) ?? this.memberNameCache.get(cacheKey)
    if (!name) {
      const info = await this.api.memberInfo(group, openid).catch(() => null)
      name = info?.username
      if (name) this.memberNameCache.set(cacheKey, name)
      else this.log(`群成员信息接口没取到昵称（${mask(openid)}），先用占位名，等他发言后自动更正`)
    }
    room.join(openid, name ?? `玩家${openid.slice(-4)}`, undefined, eventId)
  }

  private hintTo(group: string, openid: string, content: string, replyTo?: string): void {
    this.enqueue(group, () => this.deliver(group, {
      type: 'markdown',
      replyTo,
      content: `<qqbot-at-user id="${openid}" /> ${content}`,
    }))
  }

  // ---------------------------------------------------------------- Agent API

  private currentAgentRoom(): GameRoom | undefined {
    for (const room of this.rooms.values()) {
      if (room.phase !== 'ended' && room.agentPlayer) return room
    }
    return undefined
  }

  async state(since: number, waitMs: number): Promise<unknown> {
    const deadline = Date.now() + Math.max(0, waitMs)
    for (;;) {
      const room = this.currentAgentRoom()
      if (!room) {
        return this.agentRecap
          ? { inGame: false, seq: this.agentRecap.seq, lastGame: this.agentRecap.game }
          : { inGame: false, seq: 0 }
      }
      const snapshot = room.agentSnapshot()
      const seq = Number((snapshot as { seq?: number }).seq ?? 0)
      if (seq !== since || Date.now() >= deadline) return snapshot
      // 本地长轮询：50ms 检查一次，状态一变立刻返回
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  async act(body: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
    const now = Date.now()
    while (this.agentActionTimes.length > 0 && now - (this.agentActionTimes[0] ?? 0) > 10_000) {
      this.agentActionTimes.shift()
    }
    if (this.agentActionTimes.length >= 10) return { ok: false, error: 'rate_limited' }
    this.agentActionTimes.push(now)

    const room = this.currentAgentRoom()
    if (!room) return { ok: false, error: 'not_in_game' }
    const agent = room.agentPlayer
    if (!agent) return { ok: false, error: 'no_agent' }
    const type = String(body.type ?? '')
    this.log(`AI 动作：${type}${type === 'vote' ? ` seat=${String(body.seat)}` : ''}`)
    if (type === 'say') {
      const text = typeof body.text === 'string' ? body.text : ''
      return room.agentSay(agent.openid, text)
    }
    if (type === 'pass') return room.agentPass(agent.openid)
    if (type === 'vote') {
      const seat = Number(body.seat)
      if (!Number.isInteger(seat)) return { ok: false, error: 'invalid_seat' }
      return room.agentVote(agent.openid, seat)
    }
    if (type === 'abstain') return room.agentVote(agent.openid, 0)
    return { ok: false, error: 'unknown_action' }
  }

  private allowed(group: string): boolean {
    return this.allowedGroups.size === 0 || this.allowedGroups.has(group)
  }

  private cleanupIfEnded(group: string): void {
    const room = this.rooms.get(group)
    if (room && room.phase === 'ended') {
      if (room.agentPlayer) {
        this.agentRecap = { seq: room.seq, game: room.recapSnapshot() }
      }
      this.timers.delete(group)
      this.rooms.delete(group)
    }
  }
}

function mask(value: string): string {
  return value.length <= 8 ? value : `${value.slice(0, 4)}…${value.slice(-4)}`
}
