/**
 * 谁是卧底的纯状态机：不碰网络、不读真实时钟，所有 I/O 通过 RoomCtx 注入。
 * 这样单测可以用假时钟 + 收集消息，把平票/加时/挂机/胜负这些分支都跑一遍。
 */
import { pickPair, type WordPair } from './words.ts'

export type VoteMode = 'public' | 'hidden'
export type SpeakMode = 'sequential' | 'free'
export type Phase = 'joining' | 'speaking' | 'voting' | 'ended'

export interface Settings {
  voteMode: VoteMode
  speakMode: SpeakMode
  /** null = 按人数/票型自动 */
  spyCount: number | null
}

export interface Player {
  openid: string
  nickname: string
  /** 1 起，按加入顺序 */
  seat: number
  word: string
  isSpy: boolean
  alive: boolean
  idleStrikes: number
  idle: boolean
  spoke: boolean
  passed: boolean
}

export interface Button {
  id: string
  label: string
  data: string
  /** 未设置 = 所有人可点 */
  allowed?: string[]
  visitedLabel?: string
  style?: number
  /** true = 从这一颗按钮开始换行 */
  rowBreak?: boolean
}

export type OutMessage =
  | { type: 'text'; content: string; replyTo?: string; eventId?: string }
  | { type: 'markdown'; content: string; buttons?: Button[]; replyTo?: string; eventId?: string }

export interface RoomCtx {
  now(): number
  send(msg: OutMessage): void
  /** 同一时刻房间只保留一个定时器，调用即替换 */
  schedule(fn: () => void, ms: number): void
  cancel(): void
}

export const MAX_PLAYERS = 10
export const MIN_PLAYERS = 4
export const JOIN_TIMEOUT_MS = 120_000
export const SPEAK_TIMEOUT_MS = 60_000
export const FREE_SPEAK_TIMEOUT_MS = 180_000
export const VOTE_TIMEOUT_MS = 60_000

const AT = (openid: string): string => `<qqbot-at-user id="${openid}" />`

export class GameRoom {
  readonly groupOpenid: string
  hostOpenid = ''
  settings: Settings = { voteMode: 'public', speakMode: 'sequential', spyCount: null }
  phase: Phase = 'joining'
  players: Player[] = []
  round = 0
  pair: WordPair | null = null
  order: number[] = []
  speakerIdx = 0
  isOvertime = false
  freeSpeech = false
  tieSeats: number[] = []
  votes = new Map<number, number>() // voter seat -> target seat
  recentPairIds: number[] = []
  lastMsgId: string | undefined

  private readonly ctx: RoomCtx
  private readonly rng: () => number

  constructor(groupOpenid: string, ctx: RoomCtx, rng: () => number = Math.random) {
    this.groupOpenid = groupOpenid
    this.ctx = ctx
    this.rng = rng
  }

  // ---------------------------------------------------------------- 开局与加入

  open(host: { openid: string; nickname: string }, replyTo?: string): void {
    this.hostOpenid = host.openid
    this.phase = 'joining'
    this.players = [this.makePlayer(host, 1)]
    this.ctx.send({
      type: 'markdown',
      replyTo,
      content: [
        '## 谁是卧底 · 开局',
        '',
        `房主：${AT(host.openid)}`,
        '',
        `上车：点下方「加入」按钮，或 @机器人 /加入（${MIN_PLAYERS}~${MAX_PLAYERS} 人，${JOIN_TIMEOUT_MS / 60_000} 分钟无人加入自动开始或取消）`,
        '房主可点下方按钮调整配置：',
      ].join('\n'),
      buttons: this.lobbyButtons(),
    })
    this.armJoinTimer()
  }

  join(openid: string, nickname: string, replyTo?: string, eventId?: string): void {
    if (this.phase !== 'joining') {
      this.ctx.send({ type: 'text', replyTo, eventId, content: '游戏已经开始了，等下一局吧。' })
      return
    }
    if (this.players.some((p) => p.openid === openid)) {
      this.ctx.send({ type: 'text', replyTo, eventId, content: '你已经在车上了。' })
      return
    }
    if (this.players.length >= MAX_PLAYERS) {
      this.ctx.send({ type: 'text', replyTo, eventId, content: `人满了（${MAX_PLAYERS} 人）。` })
      return
    }
    const player = this.makePlayer({ openid, nickname }, this.players.length + 1)
    this.players.push(player)
    this.ctx.send({
      type: 'text',
      replyTo,
      eventId,
      content: `${player.seat}号 ${player.nickname} 加入，当前 ${this.players.length} 人。`,
    })
    if (this.players.length >= MAX_PLAYERS) {
      this.startGame()
      return
    }
    this.armJoinTimer()
  }

  toggleConfig(byOpenid: string, key: string, eventId?: string): void {
    if (byOpenid !== this.hostOpenid) {
      this.ctx.send({ type: 'text', eventId, content: '只有房主能改配置。' })
      return
    }
    if (this.phase !== 'joining') {
      this.ctx.send({ type: 'text', eventId, content: '开局后不能再改配置了。' })
      return
    }
    let label = ''
    let value = ''
    if (key === 'vote') {
      this.settings.voteMode = this.settings.voteMode === 'public' ? 'hidden' : 'public'
      label = '票型'
      value = this.settings.voteMode === 'public' ? '公开' : '隐藏'
    } else if (key === 'speak') {
      this.settings.speakMode = this.settings.speakMode === 'sequential' ? 'free' : 'sequential'
      label = '发言'
      value = this.settings.speakMode === 'sequential' ? '顺序' : '自由'
    } else if (key === 'spy') {
      this.settings.spyCount = this.settings.spyCount === null ? 2 : this.settings.spyCount >= 4 ? null : this.settings.spyCount + 1
      label = '卧底数'
      value = this.settings.spyCount === null ? '自动' : `${this.settings.spyCount} 人`
    } else {
      return
    }
    this.ctx.send({
      type: 'markdown',
      eventId,
      content: `房主已调整「${label}」为 **${value}**\n\n当前配置：${this.settingsSummary()}`,
    })
  }

  startByHost(byOpenid: string, replyTo?: string): void {
    if (byOpenid !== this.hostOpenid) {
      this.ctx.send({ type: 'text', replyTo, content: '只有房主能开始。' })
      return
    }
    if (this.phase !== 'joining') return
    if (this.players.length < MIN_PLAYERS) {
      this.ctx.send({ type: 'text', replyTo, content: `至少 ${MIN_PLAYERS} 人才能开始。` })
      return
    }
    this.startGame()
  }

  private armJoinTimer(): void {
    this.ctx.schedule(() => this.onJoinTimeout(), JOIN_TIMEOUT_MS)
  }

  private onJoinTimeout(): void {
    if (this.phase !== 'joining') return
    if (this.players.length >= MIN_PLAYERS) {
      this.startGame()
    } else {
      this.cancelGame(`人数不足 ${MIN_PLAYERS} 人，本局取消。`)
    }
  }

  // ---------------------------------------------------------------- 发身份与发言

  private startGame(): void {
    this.ctx.cancel()
    this.pair = pickPair(this.recentPairIds, this.rng)
    this.recentPairIds = [...this.recentPairIds.slice(-4), this.pair.id]

    const spyCount = this.resolveSpyCount()
    const seats = shuffle(this.players.map((p) => p.seat), this.rng)
    const spySeats = new Set(seats.slice(0, spyCount))
    for (const p of this.players) {
      p.isSpy = spySeats.has(p.seat)
      p.word = p.isSpy ? this.pair.undercover : this.pair.civil
      p.alive = true
      p.spoke = false
      p.passed = false
    }

    this.phase = 'speaking'
    this.round = 1
    this.sendIdentity()
    this.beginSpeak(this.aliveSeats(), this.settings.speakMode === 'free')
  }

  private sendIdentity(): void {
    const pair = this.pair
    if (!pair) return
    const spyCount = this.players.filter((p) => p.isSpy).length
    // TODO(UI): 每行按钮数目前按最长词粗估（5/4/3），需要实测不同词长下 visited_label 是否被省略号截断
    const maxLen = Math.max(...this.players.map((p) => p.word.length))
    const perRow = maxLen <= 2 ? 5 : maxLen <= 3 ? 4 : 3
    this.ctx.send({
      type: 'markdown',
      content: [
        `## 本局词组 #${pair.id}`,
        `${this.players.length} 人局 · **卧底 ${spyCount} 人**`,
        '',
        ...this.players.map((p) => `${p.seat}号：${AT(p.openid)}`),
        '',
        '点自己编号的按钮看词，别人点不了你的按钮。',
      ].join('\n'),
      buttons: this.players.map((p, i) => ({
        id: `id_${p.seat}`,
        label: String(p.seat),
        data: `id:${p.seat}`,
        allowed: [p.openid],
        visitedLabel: p.word,
        style: 1,
        rowBreak: i > 0 && i % perRow === 0,
      })),
    })
  }

  private beginSpeak(seats: number[], free: boolean): void {
    if (seats.length === 0) {
      this.cancelGame('所有玩家都已挂机，本局结束。')
      return
    }
    this.phase = 'speaking'
    this.freeSpeech = free
    this.order = seats
    this.speakerIdx = 0
    if (free) {
      this.ctx.send({
        type: 'markdown',
        content: [
          `## 第 ${this.round} 轮 · 自由发言`,
          '',
          `**${FREE_SPEAK_TIMEOUT_MS / 1000} 秒**内自由发言，说完 @机器人 /过；全部过完自动进入投票。`,
        ].join('\n'),
      })
      this.ctx.schedule(() => this.onFreeSpeechTimeout(), FREE_SPEAK_TIMEOUT_MS)
      return
    }
    this.sendSpeakerPrompt()
  }

  private sendSpeakerPrompt(): void {
    const seat = this.order[this.speakerIdx]
    const player = seat === undefined ? undefined : this.bySeat(seat)
    if (!player) {
      this.beginVote()
      return
    }
    const tag = this.isOvertime ? '加时发言' : '发言'
    this.ctx.send({
      type: 'markdown',
      content: [
        `## 第 ${this.round} 轮 · ${tag}`,
        '',
        `${player.seat}号 ${AT(player.openid)} 请发言（${SPEAK_TIMEOUT_MS / 1000} 秒），说完 @机器人 /过`,
      ].join('\n'),
    })
    this.ctx.schedule(() => this.onSpeakerTimeout(player), SPEAK_TIMEOUT_MS)
  }

  /** 任何一名成员的发言（全量消息模式下能收到），用于自由发言计数与挂机解除 */
  noteActivity(openid: string): void {
    const player = this.byOpenid(openid)
    if (!player || !player.alive) return
    if (player.idle || player.idleStrikes > 0) {
      player.idle = false
      player.idleStrikes = 0
    }
    if (this.phase === 'speaking' && this.freeSpeech) {
      player.spoke = true
      this.maybeFinishFreeSpeech()
    }
  }

  /** 用户 @机器人 /过 */
  pass(openid: string, replyTo?: string): void {
    const player = this.byOpenid(openid)
    if (!player || !player.alive) return
    if (this.phase !== 'speaking') {
      this.ctx.send({ type: 'text', replyTo, content: '现在不是发言阶段。' })
      return
    }
    if (this.freeSpeech) {
      player.passed = true
      this.maybeFinishFreeSpeech()
      return
    }
    const current = this.order[this.speakerIdx]
    if (current !== player.seat) {
      this.ctx.send({ type: 'text', replyTo, content: `还没轮到你，现在是 ${current ?? '?'}号。` })
      return
    }
    this.advanceSpeaker()
  }

  private advanceSpeaker(): void {
    this.speakerIdx += 1
    if (this.speakerIdx >= this.order.length) {
      this.beginVote()
      return
    }
    this.sendSpeakerPrompt()
  }

  private onSpeakerTimeout(player: Player): void {
    if (this.phase !== 'speaking') return
    this.strikeIdle(player, `${player.seat}号 ${player.nickname} 超时未发言`)
    this.advanceSpeaker()
  }

  private maybeFinishFreeSpeech(): void {
    // 自由发言也只认「@机器人 /过」，没过的玩家等 180s 超时
    const pending = this.players.filter((p) => p.alive && !p.idle && !p.passed)
    if (pending.length === 0) this.beginVote()
  }

  private onFreeSpeechTimeout(): void {
    if (this.phase !== 'speaking') return
    this.ctx.send({ type: 'text', content: '自由发言时间到，进入投票。' })
    this.beginVote()
  }

  // ---------------------------------------------------------------- 投票与结算

  beginVote(): void {
    this.ctx.cancel()
    this.phase = 'voting'
    this.freeSpeech = false
    this.votes.clear()
    const candidates = this.isOvertime ? this.tieSeats : this.aliveSeats()
    const voters = this.players.filter((p) => p.alive && !p.idle).map((p) => p.openid)
    if (voters.length === 0) {
      this.cancelGame('所有玩家都已挂机，本局结束。')
      return
    }
    const head = this.isOvertime ? '加时投票' : '投票'
    this.ctx.send({
      type: 'markdown',
      content: [
        `## 第 ${this.round} 轮 · ${head}`,
        '',
        `${this.settings.voteMode === 'hidden' ? '隐藏票型：不公开票数。' : '公开票型：实时公布票数。'}`,
        '',
        ...candidates.map((seat) => {
          const p = this.bySeat(seat)
          return `${seat}号：${p ? AT(p.openid) : `(${seat})`}`
        }),
        '',
        `点编号按钮投票（${VOTE_TIMEOUT_MS / 1000} 秒内，超时视为弃票）`,
      ].join('\n'),
      buttons: candidates.map((seat) => ({
        id: `vote_${seat}`,
        label: String(seat),
        data: `vote:${seat}`,
        allowed: voters,
        visitedLabel: '已投',
        style: 1,
      })),
    })
    this.ctx.schedule(() => this.onVoteTimeout(), VOTE_TIMEOUT_MS)
  }

  castVote(voterOpenid: string, targetSeat: number, eventId?: string): void {
    if (this.phase !== 'voting') {
      this.ctx.send({ type: 'text', eventId, content: '现在不是投票阶段。' })
      return
    }
    const voter = this.byOpenid(voterOpenid)
    if (!voter || !voter.alive) {
      this.ctx.send({ type: 'text', eventId, content: '你不在本局存活玩家中。' })
      return
    }
    if (voter.idle) {
      this.ctx.send({ type: 'text', eventId, content: '你已被判定为挂机，本局不参与投票。' })
      return
    }
    const target = this.bySeat(targetSeat)
    if (!target || !target.alive) {
      this.ctx.send({ type: 'text', eventId, content: '该玩家不在可投范围内。' })
      return
    }
    if (this.isOvertime && !this.tieSeats.includes(targetSeat)) {
      this.ctx.send({ type: 'text', eventId, content: '加时投票只能投给平票的玩家。' })
      return
    }
    if (this.votes.has(voter.seat)) {
      this.ctx.send({ type: 'text', eventId, content: '你已经投过了。' })
      return
    }
    this.votes.set(voter.seat, targetSeat)
    this.ctx.send({
      type: 'text',
      eventId,
      content: this.settings.voteMode === 'public'
        ? `已记录：你投给了 ${targetSeat}号。`
        : '已记录你的投票。',
    })
    const pending = this.players.filter((p) => p.alive && !p.idle && !this.votes.has(p.seat))
    if (pending.length === 0) this.settle()
  }

  private tallyText(): string {
    const counts = this.tally()
    const parts = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([seat, n]) => `${seat}号 ${n} 票`)
    return parts.length ? `（当前：${parts.join('，')}）` : ''
  }

  private onVoteTimeout(): void {
    if (this.phase !== 'voting') return
    for (const p of this.players) {
      if (p.alive && !p.idle && !this.votes.has(p.seat)) {
        this.strikeIdle(p, `${p.seat}号 ${p.nickname} 未投票，视为弃票`)
      }
    }
    this.settle()
  }

  private tally(): Map<number, number> {
    const counts = new Map<number, number>()
    for (const target of this.votes.values()) counts.set(target, (counts.get(target) ?? 0) + 1)
    return counts
  }

  private settle(): void {
    this.ctx.cancel()
    if (this.votes.size === 0) {
      this.ctx.send({ type: 'text', content: '这轮没有人投票，进入下一轮。' })
      this.nextRound()
      return
    }
    if (this.settings.voteMode === 'public') {
      const detail = [...this.votes.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([voter, target]) => `${voter}号→${target}号`)
        .join('，')
      this.ctx.send({ type: 'text', content: `投票明细：${detail}` })
    }
    const counts = this.tally()
    const max = Math.max(...counts.values())
    const top = [...counts.entries()].filter(([, n]) => n === max).map(([seat]) => seat).sort((a, b) => a - b)

    if (top.length === 1) {
      const deadSeat = top[0]
      if (deadSeat === undefined) return
      const dead = this.bySeat(deadSeat)
      if (!dead) return
      dead.alive = false
      this.ctx.send({
        type: 'markdown',
        content: `**${dead.seat}号 ${AT(dead.openid)} 得 ${max} 票，出局。**`,
      })
      this.isOvertime = false
      this.tieSeats = []
      this.checkWin()
      return
    }

    if (this.isOvertime) {
      this.ctx.send({
        type: 'text',
        content: `再次平票（${top.join('、')}号），本轮无人出局，直接进入下一轮。`,
      })
      this.isOvertime = false
      this.tieSeats = []
      this.nextRound()
      return
    }

    this.isOvertime = true
    this.tieSeats = top
    this.ctx.send({
      type: 'text',
      content: `平票（${top.join('、')}号），进入加时：仅这几位再发言一轮，然后重投。`,
    })
    this.beginSpeak(top, false)
  }

  private checkWin(): void {
    const civ = this.players.filter((p) => p.alive && !p.isSpy).length
    const spy = this.players.filter((p) => p.alive && p.isSpy).length
    if (spy === 0) {
      this.finish('平民胜利')
      return
    }
    if (civ < spy || civ === 1) {
      this.finish('卧底胜利')
      return
    }
    this.nextRound()
  }

  private nextRound(): void {
    this.round += 1
    this.votes.clear()
    for (const p of this.players) {
      p.spoke = false
      p.passed = false
    }
    this.beginSpeak(this.speakableSeats(), this.settings.speakMode === 'free' && !this.isOvertime)
  }

  private finish(title: string): void {
    this.phase = 'ended'
    this.ctx.cancel()
    const pair = this.pair
    this.ctx.send({
      type: 'markdown',
      content: [
        `## 游戏结束 · ${title}`,
        pair ? `词组 #${pair.id}` : '',
        '',
        ...this.players.map(
          (p) => `${p.seat}号 ${AT(p.openid)} 词：${p.word}（${p.isSpy ? '卧底' : '平民'}）${p.alive ? '' : ' · 已出局'}`,
        ),
      ].filter(Boolean).join('\n'),
    })
  }

  /** 房主强制结束（debug 用） */
  forceEnd(byOpenid: string, replyTo?: string): void {
    if (byOpenid !== this.hostOpenid) {
      this.ctx.send({ type: 'text', replyTo, content: '只有房主能强制结束。' })
      return
    }
    if (this.phase === 'ended') return
    this.finish('房主强制结束')
  }

  /** 加入阶段退出；房主退出则转让房主 */
  leave(openid: string, replyTo?: string): void {
    if (this.phase !== 'joining') {
      this.ctx.send({ type: 'text', replyTo, content: '开局后不能退出，只能打完或等房主强制结束。' })
      return
    }
    const player = this.byOpenid(openid)
    if (!player) return
    const wasHost = openid === this.hostOpenid
    this.players = this.players.filter((p) => p.openid !== openid)
    this.players.forEach((p, i) => {
      p.seat = i + 1
    })
    if (this.players.length === 0) {
      this.cancelGame('人走光了，本局取消。')
      return
    }
    if (wasHost) {
      const next = this.players[0]
      if (next) {
        this.hostOpenid = next.openid
        this.ctx.send({
          type: 'markdown',
          replyTo,
          content: `房主 ${player.nickname} 退出，房主转给 ${AT(next.openid)}，配置按钮已更新。`,
          buttons: this.lobbyButtons(),
        })
        return
      }
    }
    this.ctx.send({
      type: 'text',
      replyTo,
      content: `${player.nickname} 退出，当前 ${this.players.length} 人。`,
    })
  }

  cancelGame(reason: string): void {
    this.phase = 'ended'
    this.ctx.cancel()
    this.ctx.send({ type: 'text', content: reason })
  }

  // ---------------------------------------------------------------- 工具

  private makePlayer(host: { openid: string; nickname: string }, seat: number): Player {
    return {
      openid: host.openid,
      nickname: host.nickname || `玩家${seat}`,
      seat,
      word: '',
      isSpy: false,
      alive: true,
      idleStrikes: 0,
      idle: false,
      spoke: false,
      passed: false,
    }
  }

  private strikeIdle(player: Player, reason: string): void {
    player.idleStrikes += 1
    if (player.idleStrikes >= 2 && !player.idle) {
      player.idle = true
      this.ctx.send({
        type: 'text',
        content: `${reason}\n${player.seat}号 ${player.nickname} 连续 ${player.idleStrikes} 次超时，视为挂机，后续跳过。`,
      })
      return
    }
    this.ctx.send({ type: 'text', content: reason })
  }

  private resolveSpyCount(): number {
    const n = this.players.length
    const auto = this.settings.voteMode === 'public' ? (n <= 7 ? 2 : 3) : 2
    const wanted = this.settings.spyCount ?? auto
    return Math.max(1, Math.min(wanted, Math.floor(n / 2)))
  }

  private settingsSummary(): string {
    const vote = this.settings.voteMode === 'public' ? '公开票型' : '隐藏票型'
    const speak = this.settings.speakMode === 'sequential' ? '顺序发言' : '自由发言'
    const spy = this.settings.spyCount === null ? '卧底自动' : `卧底 ${this.settings.spyCount} 人`
    return `${vote} / ${speak} / ${spy}`
  }

  private lobbyButtons(): Button[] {
    return [
      { id: 'join_btn', label: '加入', data: 'join', style: 4 },
      // 配置按钮不要 visited_label：带 visited 状态的按钮点过一次后可能就点不动了，需要能来回切
      { id: 'cfg_vote', label: '票型', data: 'cfg:vote', allowed: [this.hostOpenid], style: 1, rowBreak: true },
      { id: 'cfg_speak', label: '发言', data: 'cfg:speak', allowed: [this.hostOpenid], style: 1 },
      { id: 'cfg_spy', label: '卧底数', data: 'cfg:spy', allowed: [this.hostOpenid], style: 1 },
    ]
  }

  private aliveSeats(): number[] {
    return this.players.filter((p) => p.alive).map((p) => p.seat)
  }

  /** 发言顺序里跳过已判挂机的玩家 */
  private speakableSeats(): number[] {
    return this.players.filter((p) => p.alive && !p.idle).map((p) => p.seat)
  }

  bySeat(seat: number): Player | undefined {
    return this.players.find((p) => p.seat === seat)
  }

  byOpenid(openid: string): Player | undefined {
    return this.players.find((p) => p.openid === openid)
  }

  get host(): Player | undefined {
    return this.byOpenid(this.hostOpenid)
  }
}

function shuffle<T>(list: readonly T[], rng: () => number): T[] {
  const copy = [...list]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1))
    const a = copy[i]
    const b = copy[j]
    if (a !== undefined && b !== undefined) {
      copy[i] = b
      copy[j] = a
    }
  }
  return copy
}
