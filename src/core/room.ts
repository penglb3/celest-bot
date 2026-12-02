/**
 * 谁是卧底的纯状态机：不碰网络、不读真实时钟，所有 I/O 通过 RoomCtx 注入。
 * 这样单测可以用假时钟 + 收集消息，把平票/加时/挂机/胜负这些分支都跑一遍。
 */
import { randomUUID } from 'node:crypto'
import { pickPair, themeName, THEMES, type WordPair } from './words.ts'
import { HELP_URL } from '../config.ts'

export type VoteMode = 'public' | 'hidden'
export type PlayerKind = 'human' | 'agent'
export type SpeakMode = 'sequential' | 'free'
export type Phase = 'joining' | 'speaking' | 'voting' | 'ended'

export interface Settings {
  voteMode: VoteMode
  speakMode: SpeakMode
  /** null = 随机主题 */
  theme: string | null
  /** 是否记录发言历史（默认关，房主可在配置阶段打开） */
  recordHistory: boolean
}

export interface Player {
  kind: PlayerKind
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
  history: SpeechRecord[]
}

export type AgentResult = { ok: true } | { ok: false; error: string }

export interface SpeechRecord {
  round: number
  /** 发言 / 自由发言 / 加时发言 / 投票 / 加时投票 */
  phase: string
  seat: number
  /** 发言者的 member_openid（脱敏语境用） */
  playerId: string
  text: string
}

export interface Button {
  id: string
  label: string
  /** 回调/指令按钮的 data；跳转按钮可省略 */
  data?: string
  /** 未设置 = 所有人可点 */
  allowed?: string[]
  visitedLabel?: string
  style?: number
  /** true = 从这一颗按钮开始换行 */
  rowBreak?: boolean
  /** 有 url = 跳转按钮（action.type=0），不走回调、不会触发互动事件 */
  url?: string
  /** 有 command = 指令按钮（action.type=2），点击后把「@机器人 command」塞进输入框 */
  command?: string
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

/** 昵称还没拿到时用的是「玩家 + openid 末四位」占位名 */
export function isPlaceholderName(name: string): boolean {
  return /^玩家[0-9A-Za-z]{4}$/.test(name)
}

export class GameRoom {
  readonly groupOpenid: string
  hostOpenid = ''
  settings: Settings = { voteMode: 'public', speakMode: 'sequential', theme: null, recordHistory: false }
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
  /** 状态版本号：阶段/轮次/投票等变化时自增，供 Agent API 做幂等与长轮询 */
  seq = 0
  /** 当前阶段的截止时间（epoch ms），0 = 无 */
  deadlineAt = 0
  /** 公开发言流水（只有公开信息），给 AI 当上下文；结算清空 */
  publicTranscript: SpeechRecord[] = []
  gameId = randomUUID()
  voteHistory: Array<{ round: number; voterSeat: number; targetSeat: number }> = []
  deaths: Array<{ round: number; seat: number; votes: number; voters: number[] }> = []
  result: string | null = null

  private readonly ctx: RoomCtx
  private readonly rng: () => number
  private readonly shuffleSeats: (seats: number[]) => number[]

  constructor(
    groupOpenid: string,
    ctx: RoomCtx,
    rng: () => number = Math.random,
    shuffleSeats?: (seats: number[]) => number[],
  ) {
    this.groupOpenid = groupOpenid
    this.ctx = ctx
    this.rng = rng
    this.shuffleSeats = shuffleSeats ?? ((seats) => shuffle(seats, rng))
  }

  // ---------------------------------------------------------------- 开局与加入

  private schedule(fn: () => void, ms: number): void {
    this.deadlineAt = this.ctx.now() + ms
    this.ctx.schedule(fn, ms)
  }

  private cancelTimer(): void {
    this.deadlineAt = 0
    this.ctx.cancel()
  }

  private bump(): void {
    this.seq += 1
  }

  private hint(openid: string, content: string, opts: { replyTo?: string; eventId?: string } = {}): void {
    this.ctx.send({ type: 'markdown', ...opts, content: `${AT(openid)} ${content}` })
  }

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
      this.hint(openid, '游戏已经开始了，等下一局吧。', { replyTo, eventId })
      return
    }
    if (this.players.some((p) => p.openid === openid)) {
      this.hint(openid, '你已经在车上了。', { replyTo, eventId })
      return
    }
    if (this.players.length >= MAX_PLAYERS) {
      this.hint(openid, `人满了（${MAX_PLAYERS} 人）。`, { replyTo, eventId })
      return
    }
    const player = this.makePlayer({ openid, nickname }, this.players.length + 1)
    this.players.push(player)
    this.bump()
    // 拿不到昵称时直接用 @，避免出现「玩家0BDB」这种神秘 ID
    this.ctx.send({
      type: 'markdown',
      replyTo,
      eventId,
      content: `${player.seat}号 ${this.nameOrAt(player)} 加入，当前 ${this.players.length} 人。`,
    })
    if (this.players.length >= MAX_PLAYERS) {
      this.startGame()
      return
    }
    this.armJoinTimer()
  }

  toggleConfig(byOpenid: string, key: string, eventId?: string): void {
    if (byOpenid !== this.hostOpenid) {
      this.hint(byOpenid, '只有房主能改配置。', { eventId })
      return
    }
    if (this.phase !== 'joining') {
      this.hint(byOpenid, '开局后不能再改配置了。', { eventId })
      return
    }
    if (key === 'theme') {
      this.sendThemePicker(eventId)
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
    } else if (key === 'record') {
      this.settings.recordHistory = !this.settings.recordHistory
      label = '发言记录'
      value = this.settings.recordHistory ? '开启' : '关闭'
    } else {
      return
    }
    this.ctx.send({
      type: 'markdown',
      eventId,
      content: `房主已调整「${label}」为 **${value}**\n\n当前配置：${this.settingsSummary()}`,
    })
  }

  /** 主题选择器：随机 + 全部主题 */
  private sendThemePicker(eventId?: string): void {
    const buttons: Button[] = [
      { id: 'theme_random', label: '随机', data: 'theme:random', allowed: [this.hostOpenid], style: 1, rowBreak: true },
      ...THEMES.map((t, i) => ({
        id: `theme_${t.id}`,
        label: t.name,
        data: `theme:${t.id}`,
        allowed: [this.hostOpenid],
        style: 1,
        rowBreak: i === 0,
      })),
    ]
    this.ctx.send({
      type: 'markdown',
      eventId,
      content: `当前主题：**${themeName(this.settings.theme) ?? '随机'}**，点一个切换（房主专属）：`,
      buttons,
    })
  }

  setTheme(byOpenid: string, theme: string, eventId?: string): void {
    if (byOpenid !== this.hostOpenid) {
      this.hint(byOpenid, '只有房主能改主题。', { eventId })
      return
    }
    if (this.phase !== 'joining') {
      this.hint(byOpenid, '开局后不能再改主题了。', { eventId })
      return
    }
    if (theme === 'random') {
      this.settings.theme = null
    } else if (THEMES.some((t) => t.id === theme)) {
      this.settings.theme = theme
    } else {
      return
    }
    this.ctx.send({
      type: 'markdown',
      eventId,
      content: `房主已调整「主题」为 **${themeName(this.settings.theme) ?? '随机'}**\n\n当前配置：${this.settingsSummary()}`,
    })
  }

  startByHost(byOpenid: string, replyTo?: string): void {
    if (byOpenid !== this.hostOpenid) {
      this.hint(byOpenid, '只有房主能开始。', { replyTo })
      return
    }
    if (this.phase !== 'joining') return
    if (this.players.length < MIN_PLAYERS) {
      this.hint(byOpenid, `至少 ${MIN_PLAYERS} 人才能开始。`, { replyTo })
      return
    }
    this.startGame()
  }

  private armJoinTimer(): void {
    this.schedule(() => this.onJoinTimeout(), JOIN_TIMEOUT_MS)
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
    this.cancelTimer()
    this.pair = pickPair({ theme: this.settings.theme, avoid: this.recentPairIds, rng: this.rng })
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
    this.gameId = randomUUID()
    this.voteHistory = []
    this.deaths = []
    this.result = null
    this.bump()
    this.sendIdentity()
    this.beginSpeak(this.aliveSeats(), this.settings.speakMode === 'free')
  }

  private sendIdentity(): void {
    const pair = this.pair
    if (!pair) return
    const spyCount = this.players.filter((p) => p.isSpy).length
    // 一行按钮太多会挤掉 visited_label 里的词（实测 5 个/行会被省略号截断）：
    // 2 字词最多 4 个/行，3 字及以上最多 3 个/行。4 字词是否要再降为 2 个/行待实测。
    const maxLen = Math.max(...this.players.map((p) => p.word.length))
    const perRow = maxLen <= 2 ? 4 : 3
    this.ctx.send({
      type: 'markdown',
      content: [
        `## 本局词组 #${pair.id}`,
        `${this.players.length} 人局 · **卧底 ${spyCount} 人**${this.settings.theme ? ` · 主题：${themeName(this.settings.theme) ?? this.settings.theme}` : ''}`,
        '',
        ...this.players.map((p) => `${p.seat}号：${this.tag(p)}`),
        '',
        '点自己编号的按钮看词，别人点不了你的按钮。',
      ].join('\n'),
      buttons: [
        ...this.players.filter((p) => p.kind === 'human').map((p, i) => ({
          id: `id_${p.seat}`,
          label: String(p.seat),
          data: `id:${p.seat}`,
          allowed: [p.openid],
          visitedLabel: p.word,
          style: 1,
          rowBreak: i > 0 && i % perRow === 0,
        })),
        { id: 'reissue_btn', label: '补发身份', command: '/补发身份', style: 0, rowBreak: true },
      ],
    })
  }

  private beginSpeak(seats: number[], free: boolean): void {
    if (seats.length === 0) {
      this.cancelGame('所有玩家都已挂机，本局结束。')
      return
    }
    this.phase = 'speaking'
    this.freeSpeech = free
    this.bump()
    // 顺序发言每轮随机顺序，避免固定顺序被针对
    this.order = free ? seats : this.shuffleSeats(seats)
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
      this.schedule(() => this.onFreeSpeechTimeout(), FREE_SPEAK_TIMEOUT_MS)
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
        `${player.seat}号 ${this.tag(player)} 请发言（${SPEAK_TIMEOUT_MS / 1000} 秒），说完 @机器人 /过`,
      ].join('\n'),
    })
    this.bump()
    this.schedule(() => this.onSpeakerTimeout(player), SPEAK_TIMEOUT_MS)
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

  /** 用户说了「过」但没 @ 机器人：发一条带确认按钮的提醒（避免大家漏 @ 白等 60 秒） */
  promptPass(openid: string, replyTo?: string): void {
    if (this.phase !== 'speaking') return
    const player = this.byOpenid(openid)
    if (!player || !player.alive || player.idle) return
    if (!this.freeSpeech) {
      const current = this.order[this.speakerIdx]
      if (current !== player.seat) {
        this.hint(openid, `还没轮到你，现在是 ${current ?? '?'}号。`, { replyTo })
        return
      }
    }
    this.ctx.send({
      type: 'markdown',
      replyTo,
      content: `${this.tag(player)} 请确认完成发言（发送 "@机器人 过" 可免确认）`,
      buttons: [{ id: 'pass_confirm', label: '确认过', data: `pass:${this.round}`, allowed: [openid], visitedLabel: '已确认', style: 1 }],
    })
  }

  confirmPass(openid: string, _roundToken: string, eventId?: string): void {
    if (this.phase !== 'speaking') {
      this.hint(openid, '现在不是发言阶段。', { eventId })
      return
    }
    const player = this.byOpenid(openid)
    if (!player) return
    const beforeIdx = this.speakerIdx
    const beforePassed = player.passed
    this.pass(openid, undefined, eventId)
    // 只有真的生效（推进了顺序 / 标记为已过）才回执；没生效时 pass() 自己会提示
    const advanced = this.freeSpeech ? (player.passed && !beforePassed) : this.speakerIdx !== beforeIdx
    if (advanced) {
      this.ctx.send({ type: 'text', content: `${player.seat}号 已确认跳过发言。` })
    }
  }

  /** 用户 @机器人 /过 */
  pass(openid: string, replyTo?: string, eventId?: string): void {
    const player = this.byOpenid(openid)
    if (!player || !player.alive) return
    if (this.phase !== 'speaking') {
      this.hint(openid, '现在不是发言阶段。', { replyTo, eventId })
      return
    }
    if (this.freeSpeech) {
      player.passed = true
      this.bump()
      this.maybeFinishFreeSpeech()
      return
    }
    const current = this.order[this.speakerIdx]
    if (current !== player.seat) {
      this.hint(openid, `还没轮到你，现在是 ${current ?? '?'}号。`, { replyTo, eventId })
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
    this.strikeIdle(player, '超时未发言，请尽快继续。')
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
    this.cancelTimer()
    this.phase = 'voting'
    this.freeSpeech = false
    this.bump()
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
          return `${seat}号：${p ? this.tag(p) : `(${seat})`}`
        }),
        '',
        `点编号按钮投票，或点「弃票」（${VOTE_TIMEOUT_MS / 1000} 秒内，超时视为弃票）`,
      ].join('\n'),
      buttons: [
        ...candidates.map((seat) => ({
          id: `vote_${seat}`,
          label: String(seat),
          data: `vote:${seat}`,
          allowed: voters,
          visitedLabel: '已投',
          style: 1,
        })),
        {
          id: 'vote_abstain',
          label: '弃票',
          data: 'abstain',
          allowed: voters,
          visitedLabel: '已弃票',
          style: 3,
          rowBreak: true,
        },
      ],
    })
    this.schedule(() => this.onVoteTimeout(), VOTE_TIMEOUT_MS)
  }

  castVote(voterOpenid: string, targetSeat: number, eventId?: string): void {
    if (this.phase !== 'voting') {
      this.hint(voterOpenid, '现在不是投票阶段。', { eventId })
      return
    }
    const voter = this.byOpenid(voterOpenid)
    if (!voter || !voter.alive) {
      this.hint(voterOpenid, '你不在本局存活玩家中。', { eventId })
      return
    }
    if (voter.idle) {
      this.hint(voterOpenid, '你已被判定为挂机，本局不参与投票。', { eventId })
      return
    }
    if (targetSeat !== 0) {
      const target = this.bySeat(targetSeat)
      if (!target || !target.alive) {
        this.hint(voterOpenid, '该玩家不在可投范围内。', { eventId })
        return
      }
      if (this.isOvertime && !this.tieSeats.includes(targetSeat)) {
        this.hint(voterOpenid, '加时投票只能投给平票的玩家。', { eventId })
        return
      }
    }
    if (this.votes.has(voter.seat)) {
      this.hint(voterOpenid, '你已经投过了。', { eventId })
      return
    }
    // 投票成功不回复任何消息：按钮的 visited_label 会变成「已投」，避免刷屏
    this.votes.set(voter.seat, targetSeat)
    this.voteHistory.push({ round: this.round, voterSeat: voter.seat, targetSeat })
    this.bump()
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
    const abstainers: Player[] = []
    for (const p of this.players) {
      if (p.alive && !p.idle && !this.votes.has(p.seat)) {
        abstainers.push(p)
        this.strikeIdle(p, '', true)
      }
    }
    this.settle(abstainers)
  }

  private tally(): Map<number, number> {
    const counts = new Map<number, number>()
    for (const target of this.votes.values()) {
      if (target === 0) continue
      counts.set(target, (counts.get(target) ?? 0) + 1)
    }
    return counts
  }

  private settle(abstainers: Player[] = []): void {
    this.cancelTimer()
    const head: string[] = []
    if (this.settings.voteMode === 'public' && this.votes.size > 0) {
      const lines = [...this.tally().entries()]
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .map(([seat, n]) => {
          const voters = [...this.votes.entries()].filter(([, target]) => target === seat).map(([voter]) => `${voter}号`)
          return `${seat}号 得${n}票 <-- ${voters.join('，')}。`
        })
      head.push(['投票明细：', ...lines].join('\n'))
    }
    const explicitAbstain = [...this.votes.entries()].filter(([, target]) => target === 0).map(([voter]) => voter)
    const abstainSeats = [...new Set([...abstainers.map((p) => p.seat), ...explicitAbstain])].sort((a, b) => a - b)
    if (abstainSeats.length > 0 && this.settings.voteMode === 'public') {
      head.push(`弃票：${abstainSeats.map((seat) => `${seat}号`).join('、')}。`)
    }
    const justIdle = abstainers.filter((p) => p.idle)
    if (justIdle.length > 0) {
      head.push(`判定挂机：${justIdle.map((p) => `${p.seat}号 ${this.tag(p)}`).join('、')}。后续跳过发言与投票直至有操作。`)
    }

    const compose = (tail: string): string =>
      head.length > 0 ? `${head.join('\n\n')}\n\n----------\n\n${tail}` : tail

    if (this.votes.size === 0) {
      const tail = this.settings.voteMode === 'public' ? '这轮没有人投票，进入下一轮。' : '本轮无人出局，进入下一轮。'
      this.ctx.send({ type: 'markdown', content: compose(tail) })
      this.nextRound()
      return
    }
    const counts = this.tally()
    if (counts.size === 0) {
      const tail = this.settings.voteMode === 'public' ? '本轮全部弃票，无人出局，进入下一轮。' : '本轮无人出局，进入下一轮。'
      this.ctx.send({ type: 'markdown', content: compose(tail) })
      this.isOvertime = false
      this.tieSeats = []
      this.nextRound()
      return
    }
    const max = Math.max(...counts.values())
    const top = [...counts.entries()].filter(([, n]) => n === max).map(([seat]) => seat).sort((a, b) => a - b)

    if (top.length === 1) {
      const deadSeat = top[0]
      if (deadSeat === undefined) return
      const dead = this.bySeat(deadSeat)
      if (!dead) return
      dead.alive = false
      this.deaths.push({
        round: this.round,
        seat: dead.seat,
        votes: max,
        voters: [...this.votes.entries()].filter(([, target]) => target === dead.seat).map(([voter]) => voter),
      })
      this.ctx.send({
        type: 'markdown',
        content: compose(`**${dead.seat}号 ${this.tag(dead)} 得 ${max} 票，出局。**`),
      })
      this.isOvertime = false
      this.tieSeats = []
      this.checkWin()
      return
    }

    if (this.isOvertime) {
      this.ctx.send({
        type: 'markdown',
        content: compose(`再次平票（${top.join('、')}号），本轮无人出局，直接进入下一轮。`),
      })
      this.isOvertime = false
      this.tieSeats = []
      this.nextRound()
      return
    }

    this.isOvertime = true
    this.tieSeats = top
    this.ctx.send({
      type: 'markdown',
      content: compose(`平票（${top.join('、')}号），进入加时：仅这几位再发言一轮，然后重投。`),
    })
    const speakers = top.filter((seat) => !this.bySeat(seat)?.idle)
    this.beginSpeak(speakers.length > 0 ? speakers : top, false)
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
    this.result = title
    this.bump()
    this.cancelTimer()
    this.clearHistories()
    const pair = this.pair
    this.ctx.send({
      type: 'markdown',
      content: [
        `## 游戏结束 · ${title}`,
        pair ? `词组 #${pair.id}` : '',
        '',
        ...this.players.map(
          (p) => `${p.seat}号 ${this.tag(p)} 词：${p.word}（${p.isSpy ? '卧底' : '平民'}）${p.alive ? '' : ' · 已出局'}`,
        ),
      ].filter(Boolean).join('\n'),
    })
  }

  /** 房主强制结束（debug 用）：开局前只取消，不公布身份 */
  forceEnd(byOpenid: string, replyTo?: string): void {
    if (byOpenid !== this.hostOpenid) {
      this.hint(byOpenid, '只有房主能强制结束。', { replyTo })
      return
    }
    if (this.phase === 'ended') return
    if (this.phase === 'joining') {
      this.phase = 'ended'
      this.cancelTimer()
      this.ctx.send({ type: 'text', content: '房主结束了本局（游戏还没开始）。' })
      return
    }
    this.finish('房主强制结束')
  }

  /** 加入阶段退出；房主退出则转让房主 */
  leave(openid: string, replyTo?: string): void {
    if (this.phase !== 'joining') {
      this.hint(openid, '开局后不能退出，只能打完或等房主强制结束。', { replyTo })
      return
    }
    const player = this.byOpenid(openid)
    if (!player) return
    const wasHost = openid === this.hostOpenid
    this.players = this.players.filter((p) => p.openid !== openid)
    this.bump()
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
          content: `房主 ${player.seat}号 退出，房主转给 ${this.tag(next)}，配置按钮已更新。`,
          buttons: this.lobbyButtons(),
        })
        return
      }
    }
    this.ctx.send({
      type: 'text',
      replyTo,
      content: `${player.seat}号 退出，当前 ${this.players.length} 人。`,
    })
  }

  cancelGame(reason: string): void {
    this.phase = 'ended'
    this.result = reason
    this.bump()
    this.cancelTimer()
    this.clearHistories()
    this.ctx.send({ type: 'text', content: reason })
  }

  /** 补发身份：只给请求者发一条只有他自己按钮的消息 */
  reissueIdentity(openid: string, replyTo?: string): void {
    if (this.phase === 'joining') {
      this.hint(openid, '游戏还没开始呢！', { replyTo })
      return
    }
    if (this.phase === 'ended') return
    const player = this.byOpenid(openid)
    if (!player) {
      this.hint(openid, '你不在本局玩家中。', { replyTo })
      return
    }
    if (player.kind === 'agent') return
    this.ctx.send({
      type: 'markdown',
      replyTo,
      content: `${AT(openid)} 你的身份（词组 #${this.pair?.id ?? '?'}），点按钮查看：`,
      buttons: [{
        id: `id_${player.seat}`,
        label: String(player.seat),
        data: `id:${player.seat}`,
        allowed: [player.openid],
        visitedLabel: player.word,
        style: 1,
      }],
    })
  }

  // ---------------------------------------------------------------- AI 玩家

  get agentPlayer(): Player | undefined {
    return this.players.find((p) => p.kind === 'agent')
  }

  /** 开局阶段把 AI 玩家加进房间 */
  addAgent(name: string): Player | null {
    if (this.phase !== 'joining' || this.players.length >= MAX_PLAYERS) return null
    if (this.agentPlayer) return null
    const openid = `agent:${name}`
    if (this.players.some((p) => p.openid === openid)) return null
    const player = this.makePlayer({ openid, nickname: name }, this.players.length + 1, 'agent')
    this.players.push(player)
    this.armJoinTimer()
    this.bump()
    this.ctx.send({
      type: 'markdown',
      content: `${player.seat}号 ${player.nickname}（AI） 加入，当前 ${this.players.length} 人。`,
    })
    return player
  }

  /** 加入阶段踢出 AI 玩家，并重新编号座位 */
  removeAgent(): boolean {
    if (this.phase !== 'joining') return false
    const agent = this.agentPlayer
    if (!agent) return false
    const seat = agent.seat
    this.players = this.players.filter((p) => p !== agent)
    this.players.forEach((p, i) => {
      p.seat = i + 1
    })
    this.bump()
    this.ctx.send({
      type: 'text',
      content: `${seat}号 ${agent.nickname}（AI） 已被踢出，当前 ${this.players.length} 人。`,
    })
    return true
  }

  agentSay(openid: string, text: string): AgentResult {
    const player = this.checkAgentTurn(openid)
    if ('error' in player) return player
    const clean = sanitizeSpeech(text)
    if (!clean) return { ok: false, error: 'empty_text' }
    this.recordSpeech(openid, clean)
    player.spoke = true
    this.bump()
    this.ctx.send({
      type: 'markdown',
      content: `${player.seat}号 ${player.nickname}（AI）：${clean}`,
    })
    return { ok: true }
  }

  agentPass(openid: string): AgentResult {
    const player = this.checkAgentTurn(openid)
    if ('error' in player) return player
    this.pass(openid)
    this.bump()
    return { ok: true }
  }

  agentVote(openid: string, targetSeat: number): AgentResult {
    if (this.phase !== 'voting') return { ok: false, error: 'not_voting' }
    const player = this.byOpenid(openid)
    if (!player || player.kind !== 'agent') return { ok: false, error: 'not_agent' }
    if (!player.alive) return { ok: false, error: 'dead' }
    if (this.votes.has(player.seat)) return { ok: false, error: 'already_voted' }
    if (targetSeat !== 0) {
      const target = this.bySeat(targetSeat)
      if (!target || !target.alive) return { ok: false, error: 'invalid_target' }
      if (this.isOvertime && !this.tieSeats.includes(targetSeat)) return { ok: false, error: 'not_tie_candidate' }
    }
    this.castVote(openid, targetSeat)
    return { ok: true }
  }

  /** 给 Agent API 的状态快照：只含公开信息 + 自己的词 */
  agentSnapshot(): Record<string, unknown> {
    const p = this.agentPlayer
    if (!p) return { inGame: false, seq: this.seq }
    const speaking = this.phase === 'speaking'
    const voting = this.phase === 'voting'
    const myTurn = speaking
      ? (this.freeSpeech ? p.alive && !p.idle && !p.passed : this.order[this.speakerIdx] === p.seat)
      : voting
        ? (p.alive && !p.idle && !this.votes.has(p.seat))
        : false
    const votesAgainstYou = this.settings.voteMode === 'public'
      ? [...this.votes.entries()].filter(([, target]) => target === p.seat).map(([voter]) => voter)
      : null
    return {
      inGame: this.phase !== 'ended',
      seq: this.seq,
      gameId: this.gameId,
      phase: this.phase,
      voteMode: this.settings.voteMode,
      speakMode: this.settings.speakMode,
      round: this.round,
      seat: p.seat,
      word: p.word,
      alive: this.players.filter((x) => x.alive).map((x) => ({
        seat: x.seat,
        id: x.openid,
        self: x.seat === p.seat,
      })),
      deaths: this.deaths.map((d) => (this.settings.voteMode === 'public'
        ? {
            round: d.round,
            seat: d.seat,
            votes: d.votes,
            voters: d.voters.map((seat) => this.bySeat(seat)?.openid).filter(Boolean),
          }
        : { round: d.round, seat: d.seat })),
      votesAgainstYou,
      yourVote: this.votes.get(p.seat) ?? null,
      yourTurn: myTurn,
      freeSpeech: this.freeSpeech,
      canSay: speaking && myTurn && p.alive,
      canPass: speaking && myTurn,
      canVote: voting && myTurn,
      voteCandidates: voting ? (this.isOvertime ? [...this.tieSeats] : this.aliveSeats()) : [],
      deadlineInMs: this.deadlineAt > 0 ? Math.max(0, this.deadlineAt - this.ctx.now()) : 0,
      transcript: this.publicTranscript.slice(-60).map((r) => ({
        round: r.round,
        phase: r.phase,
        seat: r.seat,
        text: r.text,
      })),
    }
  }

  /** 一局结束后的完整复盘（脱敏：座位号 + member_openid，无昵称） */
  recapSnapshot(): Record<string, unknown> {
    return {
      gameId: this.gameId,
      result: this.result,
      voteMode: this.settings.voteMode,
      speakMode: this.settings.speakMode,
      players: this.players.map((p) => ({
        seat: p.seat,
        id: p.openid,
        word: p.word,
        spy: p.isSpy,
        alive: p.alive,
      })),
      deaths: this.deaths.map((d) => (this.settings.voteMode === 'public'
        ? {
            round: d.round,
            seat: d.seat,
            votes: d.votes,
            voters: d.voters.map((seat) => this.bySeat(seat)?.openid).filter(Boolean),
          }
        : { round: d.round, seat: d.seat })),
      votes: this.voteHistory.map((v) => ({
        round: v.round,
        voter: this.bySeat(v.voterSeat)?.openid,
        target: this.bySeat(v.targetSeat)?.openid,
      })),
      transcript: this.publicTranscript,
    }
  }

  private checkAgentTurn(openid: string): Player | { ok: false; error: string } {
    const player = this.byOpenid(openid)
    if (!player || player.kind !== 'agent') return { ok: false, error: 'not_agent' }
    if (this.phase !== 'speaking') return { ok: false, error: 'not_speaking' }
    if (!player.alive) return { ok: false, error: 'dead' }
    if (!this.freeSpeech && this.order[this.speakerIdx] !== player.seat) return { ok: false, error: 'not_your_turn' }
    return player
  }

  /** 玩家发言后把占位昵称更正成真实群昵称（只影响后续消息） */
  rename(openid: string, nickname: string): void {
    const player = this.byOpenid(openid)
    if (player && nickname && player.nickname !== nickname) player.nickname = nickname
  }

  /** 记录一条玩家发言：公开发言总是进 transcript（给 AI 当上下文），历史按房主开关决定是否存 */
  recordSpeech(openid: string, text: string): void {
    if (this.phase !== 'speaking' && this.phase !== 'voting') return
    const player = this.byOpenid(openid)
    if (!player || !player.alive) return
    const clean = normalizeSpeech(text)
    if (!clean) return
    const record: SpeechRecord = {
      round: this.round,
      phase: this.currentPhaseLabel(),
      seat: player.seat,
      playerId: player.openid,
      text: clean.slice(0, 300),
    }
    this.publicTranscript.push(record)
    if (this.publicTranscript.length > 200) this.publicTranscript.shift()
    if (this.settings.recordHistory) {
      player.history.push(record)
      if (player.history.length > 100) player.history.shift()
    }
  }

  private currentPhaseLabel(): string {
    if (this.phase === 'voting') return this.isOvertime ? '加时投票' : '投票'
    if (this.phase === 'speaking') {
      if (this.isOvertime) return '加时发言'
      return this.freeSpeech ? '自由发言' : '发言'
    }
    return '其他'
  }

  getHistory(seat: number): { player: Player; items: SpeechRecord[] } | undefined {
    const player = this.bySeat(seat)
    return player ? { player, items: player.history } : undefined
  }

  // ---------------------------------------------------------------- 工具

  /** 群消息里对玩家的称呼：agent 不能 @（虚拟 openid），用“名字（AI）” */
  private tag(player: Player): string {
    return player.kind === 'agent' ? `${player.nickname}（AI）` : AT(player.openid)
  }

  private nameOrAt(player: Player): string {
    if (player.kind === 'agent') return `${player.nickname}（AI）`
    return isPlaceholderName(player.nickname) ? AT(player.openid) : player.nickname
  }

  private makePlayer(host: { openid: string; nickname: string }, seat: number, kind: PlayerKind = 'human'): Player {
    return {
      kind,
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
      history: [],
    }
  }

  private clearHistories(): void {
    for (const p of this.players) p.history = []
    this.publicTranscript = []
  }

  private strikeIdle(player: Player, reason: string, silent = false): void {
    player.idleStrikes += 1
    // AI 的“超时”通常是模型慢，不按人类挂机规则永久跳过
    if (player.kind === 'agent') {
      if (!silent) this.ctx.send({ type: 'markdown', content: `${this.tag(player)} ${player.seat}号 ${reason}` })
      return
    }
    if (silent) {
      if (player.idleStrikes >= 2) player.idle = true
      return
    }
    // 加入游戏就有推进义务：超时 @ 一下，切走了也能收到提醒
    if (player.idleStrikes >= 2 && !player.idle) {
      player.idle = true
      this.ctx.send({
        type: 'markdown',
        content: `${this.tag(player)} ${player.seat}号 连续 ${player.idleStrikes} 次超时，视为挂机，后续跳过发言与投票直至有操作。`,
      })
      return
    }
    this.ctx.send({ type: 'markdown', content: `${this.tag(player)} ${player.seat}号 ${reason}` })
  }

  /** 卧底人数只按规则自动：公开票型 5-7 人 2 个、8-10 人 3 个；隐藏票型 8-10 人 2 个 */
  /**
   * 卧底人数（与流程图一致）：
   *   公开票型：5-7 人 2 个，8-10 人 3 个；4 人 1 个
   *   隐藏票型：8-10 人 2 个；4-7 人 1 个
   */
  private resolveSpyCount(): number {
    const n = this.players.length
    const isPublic = this.settings.voteMode === 'public'
    let count = 1
    if (isPublic && n >= 5) count += 1
    if (n >= 8) count += 1
    return count
  }

  private settingsSummary(): string {
    const vote = this.settings.voteMode === 'public' ? '公开票型' : '隐藏票型'
    const speak = this.settings.speakMode === 'sequential' ? '顺序发言' : '自由发言'
    const theme = themeName(this.settings.theme) ?? '随机'
    const record = this.settings.recordHistory ? '开' : '关'
    return `${vote} / ${speak} / 主题：${theme} / 记录：${record}（卧底人数按人数自动）`
  }

  private lobbyButtons(): Button[] {
    return [
      { id: 'join_btn', label: '加入', data: 'join', style: 4 },
      { id: 'help_btn', label: '玩法', url: HELP_URL, style: 1 },
      // 配置按钮不要 visited_label：带 visited 状态的按钮点过一次后可能就点不动了，需要能来回切
      { id: 'cfg_vote', label: '票型', data: 'cfg:vote', allowed: [this.hostOpenid], style: 1, rowBreak: true },
      { id: 'cfg_speak', label: '发言', data: 'cfg:speak', allowed: [this.hostOpenid], style: 1 },
      { id: 'cfg_theme', label: '主题', data: 'cfg:theme', allowed: [this.hostOpenid], style: 1 },
      { id: 'cfg_record', label: '记录', data: 'cfg:record', allowed: [this.hostOpenid], style: 1 },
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

/** AI 发言不允许带 mention/按钮标签，防止注入 */
function sanitizeSpeech(text: string): string {
  return text
    .replace(/<@!?[^>]*>/g, '')
    .replace(/<qqbot-[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

/** 表情/图片消息在 content 里是 <faceType=...> 之类的标记，展示时换成占位文本 */
function normalizeSpeech(text: string): string {
  const cleaned = text.replace(/<faceType=[^>]*>/g, '[动画表情]').trim()
  if (!cleaned) return ''
  return cleaned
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
