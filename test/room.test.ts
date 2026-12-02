import test from 'node:test'
import assert from 'node:assert/strict'
import { GameRoom, type Button, type OutMessage, type RoomCtx } from '../src/core/room.ts'

class FakeCtx implements RoomCtx {
  messages: OutMessage[] = []
  private t = 0
  private timer: { fn: () => void; at: number } | null = null

  now(): number {
    return this.t
  }

  send(msg: OutMessage): void {
    this.messages.push(msg)
  }

  schedule(fn: () => void, ms: number): void {
    this.timer = { fn, at: this.t + ms }
  }

  cancel(): void {
    this.timer = null
  }

  advance(ms: number): void {
    this.t += ms
    const t = this.timer
    if (t && t.at <= this.t) {
      this.timer = null
      t.fn()
    }
  }

  markdowns(): Array<Extract<OutMessage, { type: 'markdown' }>> {
    return this.messages.filter((m): m is Extract<OutMessage, { type: 'markdown' }> => m.type === 'markdown')
  }

  texts(): string[] {
    return this.messages.filter((m): m is Extract<OutMessage, { type: 'text' }> => m.type === 'text').map((m) => m.content)
  }

  lastText(): string {
    const list = this.texts()
    return list[list.length - 1] ?? ''
  }
}

/** 固定 rng=0：5 人局 → 洗牌结果 [2,3,4,5,1]，卧底坐 2、3 号；词库取 #1（苹果/梨） */
function setup(n = 5): { ctx: FakeCtx; room: GameRoom } {
  const ctx = new FakeCtx()
  const room = new GameRoom('g1', ctx, () => 0, (seats) => seats)
  room.open({ openid: 'u1', nickname: '房主' }, 'm1')
  for (let i = 2; i <= n; i += 1) room.join(`u${i}`, `玩家${i}`, `m${i}`)
  room.startByHost('u1', 'm-start')
  return { ctx, room }
}

function passAll(room: GameRoom): void {
  let guard = 0
  while (room.phase === 'speaking' && !room.freeSpeech && guard < 50) {
    guard += 1
    const seat = room.order[room.speakerIdx]
    assert.ok(seat !== undefined, '发言顺序里应该有下一个玩家')
    const player = room.bySeat(seat)
    assert.ok(player)
    room.pass(player.openid)
  }
}

function voteAll(room: GameRoom, targetSeat: number): void {
  for (const p of room.players.filter((x) => x.alive && !x.idle)) {
    room.castVote(p.openid, targetSeat)
  }
}

test('开局：发身份消息带词组编号、每人一个按钮、卧底数按规则计算', () => {
  const { ctx, room } = setup(5)
  assert.equal(room.players.length, 5)
  assert.equal(room.players.filter((p) => p.isSpy).length, 2)
  const identity = ctx.markdowns().find((m) => m.content.includes('本局词组'))
  assert.ok(identity, '应该有发身份消息')
  assert.equal(identity.buttons?.filter((b) => b.data?.startsWith('id:')).length, 5, '5 人局应有 5 个身份按钮')
  assert.ok(identity.buttons?.some((b) => b.command === '/补发身份' && b.style === 0), '应有补发身份指令按钮')
  for (const p of room.players) {
    const btn: Button | undefined = identity.buttons?.find((b) => b!.label === String(p.seat))
    assert.ok(btn, `${p.seat}号应该有按钮`)
    assert.deepEqual(btn.allowed, [p.openid], '按钮只允许本人点')
    assert.equal(btn.visitedLabel, p.word)
  }
})

test('顺序发言：全部 /过 后进入投票；投票最高票出局并进入下一轮', () => {
  const { ctx, room } = setup(5)
  passAll(room)
  assert.equal(room.phase, 'voting')
  const voteMsg = ctx.markdowns().at(-1)
  assert.ok(voteMsg?.buttons)
  assert.equal(voteMsg.buttons?.filter((b) => b.data?.startsWith('vote:')).length, 5)
  assert.ok(voteMsg.buttons?.some((b) => b.data === 'abstain' && b.style === 3))

  voteAll(room, 2)
  assert.equal(room.bySeat(2)?.alive, false)
  assert.equal(room.phase, 'speaking', '还有卧底存活，应进入下一轮')
  assert.equal(room.round, 2)
})

test('平票：进入加时且只能投平票者；再加时仍平票则无人出局进入下一轮', () => {
  const { room } = setup(4)
  passAll(room)
  // 2:2 平票
  room.castVote('u1', 2)
  room.castVote('u2', 3)
  room.castVote('u3', 2)
  room.castVote('u4', 3)
  assert.equal(room.isOvertime, true)
  assert.deepEqual(room.tieSeats, [2, 3])
  assert.equal(room.phase, 'speaking')

  passAll(room)
  assert.equal(room.phase, 'voting')
  // 加时只能投 2/3 号；仍然平票
  room.castVote('u1', 2)
  room.castVote('u2', 3)
  room.castVote('u3', 2)
  room.castVote('u4', 3)
  assert.equal(room.players.every((p) => p.alive), true, '平票无人出局')
  assert.equal(room.round, 2)
  assert.equal(room.isOvertime, false)
})

test('加时投票拒绝投给非平票玩家', () => {
  const { ctx, room } = setup(4)
  passAll(room)
  room.castVote('u1', 2)
  room.castVote('u2', 3)
  room.castVote('u3', 2)
  room.castVote('u4', 3)
  passAll(room)
  room.castVote('u1', 4)
  assert.match(ctx.markdowns().at(-1)?.content ?? '', /加时投票只能投给平票的玩家/)
  assert.equal(room.votes.size, 0)
})

test('平民杀光卧底获胜', () => {
  const { ctx, room } = setup(5)
  passAll(room)
  voteAll(room, 2)
  assert.equal(room.bySeat(2)?.alive, false)
  passAll(room)
  voteAll(room, 3)
  assert.equal(room.phase, 'ended')
  const summary = ctx.markdowns().at(-1)
  assert.match(summary?.content ?? '', /平民胜利/)
  assert.match(summary?.content ?? '', /词组 #1/)
})

test('自由发言：只有显式 /过 才算完成，光说话不结束', () => {
  const ctx = new FakeCtx()
  const room = new GameRoom('g2', ctx, () => 0, (seats) => seats)
  room.open({ openid: 'u1', nickname: '房主' }, 'm1')
  room.settings.speakMode = 'free'
  for (let i = 2; i <= 5; i += 1) room.join(`u${i}`, `玩家${i}`, `m${i}`)
  room.startByHost('u1', 'm-start')
  assert.equal(room.phase, 'speaking')

  for (const p of room.players) room.noteActivity(p.openid)
  assert.equal(room.phase, 'speaking', '只是说话不算过')

  for (const p of room.players.slice(0, -1)) room.pass(p.openid)
  assert.equal(room.phase, 'speaking', '还有人没过')
  const last = room.players.at(-1)
  assert.ok(last)
  room.pass(last.openid)
  assert.equal(room.phase, 'voting')
})

test('连续两次超时判挂机，之后发言顺序跳过', () => {
  const { ctx, room } = setup(5)
  // 第 1 轮：u1 超时（第一次）
  ctx.advance(60_000)
  assert.equal(room.bySeat(1)?.idleStrikes, 1)
  passAll(room)
  voteAll(room, 4) // 投掉 4 号平民，游戏继续
  assert.equal(room.bySeat(4)?.alive, false)

  // 第 2 轮：u1 再次超时 → 挂机
  ctx.advance(60_000)
  assert.equal(room.bySeat(1)?.idle, true)
  assert.equal(room.bySeat(1)?.idleStrikes, 2)
  assert.match(ctx.markdowns().find((m) => m.content.includes('挂机'))?.content ?? '', /连续 2 次超时/)
  passAll(room)
  voteAll(room, 2) // 投掉 2 号卧底，游戏继续
  assert.equal(room.bySeat(2)?.alive, false)

  // 第 3 轮：发言顺序里不再有 1 号（挂机）和已出局的人
  assert.deepEqual(room.order, [3, 5])
})

test('人数不足超时取消；房主可提前开始', () => {
  const ctx = new FakeCtx()
  const room = new GameRoom('g3', ctx, () => 0, (seats) => seats)
  room.open({ openid: 'u1', nickname: '房主' }, 'm1')
  room.join('u2', '玩家2', 'm2')
  room.startByHost('u1', 'm-start')
  assert.match(ctx.markdowns().at(-1)?.content ?? '', /至少 4 人/)
  ctx.advance(120_000)
  assert.equal(room.phase, 'ended')
  assert.match(ctx.lastText(), /取消/)
})

test('配置：只有房主能改，toggle 生效并回显当前配置', () => {
  const { ctx, room } = setupUnstarted()
  room.toggleConfig('u2', 'vote', 'ev1')
  assert.match(ctx.markdowns().at(-1)?.content ?? '', /只有房主/)

  room.toggleConfig('u1', 'vote', 'ev2')
  assert.equal(room.settings.voteMode, 'hidden')
  assert.match(ctx.markdowns().at(-1)?.content ?? '', /房主已调整「票型」为 \*\*隐藏\*\*/)
  assert.match(ctx.markdowns().at(-1)?.content ?? '', /隐藏票型 \/ 顺序发言/)
})

function setupUnstarted(): { ctx: FakeCtx; room: GameRoom } {
  const ctx = new FakeCtx()
  const room = new GameRoom('g4', ctx, () => 0, (seats) => seats)
  room.open({ openid: 'u1', nickname: '房主' }, 'm1')
  room.join('u2', '玩家2', 'm2')
  return { ctx, room }
}


test('加入阶段可以退出；房主退出后转让房主', () => {
  const { ctx, room } = setupUnstarted()
  room.join('u3', '玩家3', 'm3')
  room.leave('u2', 'm4')
  assert.equal(room.players.length, 2)
  assert.equal(room.byOpenid('u2'), undefined)

  room.leave('u1', 'm5')
  assert.equal(room.hostOpenid, 'u3')
  assert.match(ctx.markdowns().at(-1)?.content ?? '', /房主转给/)
  assert.equal(room.byOpenid('u3')?.seat, 1)
})

test('只有房主能强制结束，结束后公布所有身份', () => {
  const { ctx, room } = setup(5)
  room.forceEnd('u2', 'm-x')
  assert.match(ctx.markdowns().at(-1)?.content ?? '', /只有房主/)
  assert.equal(room.phase, 'speaking')

  room.forceEnd('u1', 'm-y')
  assert.equal(room.phase, 'ended')
  const summary = ctx.markdowns().at(-1)
  assert.match(summary?.content ?? '', /房主强制结束/)
  assert.match(summary?.content ?? '', /词：/)
})


test('重复加入的提示会 @ 对方', () => {
  const { ctx, room } = setupUnstarted()
  room.join('u2', '玩家2', 'm3')
  const msg = ctx.markdowns().at(-1)
  assert.match(msg?.content ?? '', /^<qqbot-at-user id="u2" \/> 你已经在车上了/)
})

test('开局前强制结束不公布身份', () => {
  const { ctx, room } = setupUnstarted()
  room.forceEnd('u1', 'm-x')
  assert.equal(room.phase, 'ended')
  const content = ctx.messages.at(-1)?.type === 'text' ? ctx.messages.at(-1)?.content : ''
  assert.match(String(content), /游戏还没开始/)
  assert.equal(ctx.markdowns().some((m) => m.content.includes('词：')), false)
})


test('卧底人数按流程图规则：4 人 1 个、公开 5-7 人 2 个、公开 8-10 人 3 个、隐藏 8-10 人 2 个', () => {
  const count = (n: number, hidden: boolean): number => {
    const ctx = new FakeCtx()
    const room = new GameRoom('gx', ctx, () => 0, (seats) => seats)
    room.open({ openid: 'u1', nickname: '房主' }, 'm1')
    if (hidden) room.toggleConfig('u1', 'vote', 'ev')
    for (let i = 2; i <= n; i += 1) room.join(`u${i}`, `玩家${i}`, `m${i}`)
    room.startByHost('u1', 'm-start')
    return room.players.filter((p) => p.isSpy).length
  }
  assert.equal(count(4, false), 1)
  assert.equal(count(5, false), 2)
  assert.equal(count(7, false), 2)
  assert.equal(count(8, false), 3)
  assert.equal(count(10, false), 3)
  assert.equal(count(4, true), 1)
  assert.equal(count(8, true), 2)
  assert.equal(count(10, true), 2)
})

test('主题选择：随机/指定，指定后发身份消息带主题', () => {
  const { ctx, room } = setupUnstarted()
  room.toggleConfig('u1', 'theme', 'ev1')
  const picker = ctx.markdowns().at(-1)
  assert.equal(picker?.buttons?.length, 6)
  assert.ok(picker?.buttons?.some((b) => b.data === 'theme:random'))

  room.setTheme('u1', 'food', 'ev2')
  assert.equal(room.settings.theme, 'food')
  assert.match(ctx.markdowns().at(-1)?.content ?? '', /吃喝/)

  room.setTheme('u1', 'random', 'ev3')
  assert.equal(room.settings.theme, null)

  room.setTheme('u1', 'food', 'ev4')
  for (let i = 3; i <= 4; i += 1) room.join(`u${i}`, `玩家${i}`, `m${i}`)
  room.startByHost('u1', 'm-start')
  const identity = ctx.markdowns().find((m) => m.content.includes('本局词组'))
  assert.match(identity?.content ?? '', /主题：吃喝/)
  assert.equal(room.pair?.theme, 'food')
})

test('发言记录：开启后按条记录，结算时清空', () => {
  const { room } = setup(4)
  room.recordSpeech('u1', '这句不该被记录')
  assert.equal(room.getHistory(1)?.items.length, 0, '默认关闭')

  room.settings.recordHistory = true
  room.recordSpeech('u1', '我觉得 2 号有问题')
  room.recordSpeech('u1', '先投 2 号')
  room.recordSpeech('u2', '1 号在带节奏')
  assert.equal(room.getHistory(1)?.items.length, 2)
  assert.equal(room.getHistory(2)?.items.length, 1)

  room.forceEnd('u1', 'm-end')
  assert.equal(room.getHistory(1)?.items.length, 0, '结算后立刻清空')
})


test('开局消息带「玩法」跳转按钮（action.type=0）', () => {
  const { ctx } = setupUnstarted()
  const lobby = ctx.markdowns()[0]
  const help = lobby?.buttons?.find((b) => b.url)
  assert.ok(help, '应该有跳转按钮')
  assert.match(help.url ?? '', /docs\.qq\.com/)
})


test('玩家发言后昵称从占位名更正为真实昵称', () => {
  const ctx = new FakeCtx()
  const room = new GameRoom('g5', ctx, () => 0, (seats) => seats)
  room.open({ openid: 'u1', nickname: '房主' }, 'm1')
  room.join('u2', '玩家0BDB', 'm2')
  assert.equal(room.bySeat(2)?.nickname, '玩家0BDB')
  room.rename('u2', '星河')
  assert.equal(room.bySeat(2)?.nickname, '星河')
})


test('未 @ 的「过」发确认按钮，点确认后进入下一位', () => {
  const { ctx, room } = setup(4)
  room.promptPass('u2', 'm0')
  assert.match(ctx.markdowns().at(-1)?.content ?? '', /还没轮到你/, '非当前发言者说「过」要明确提示')

  room.promptPass('u1', 'm1')
  const prompt = ctx.markdowns().at(-1)
  assert.match(prompt?.content ?? '', /请确认完成发言/)
  const btn = prompt?.buttons?.[0]
  assert.match(btn?.data ?? '', /^pass:\d+$/)
  assert.deepEqual(btn?.allowed, ['u1'])

  room.confirmPass('u1', '1', 'ev')
  assert.equal(room.speakerIdx, 1)
})

test('投票超时的弃票合并进结算消息，不单独提醒', () => {
  const { ctx, room } = setup(4)
  passAll(room)
  const before = ctx.messages.length
  ctx.advance(60_000)

  const added = ctx.messages.slice(before)
  const texts = added.filter((m) => m.type === 'text').map((m) => m.content)
  assert.equal(texts.some((t) => t.includes('视为弃票')), false, '不应单独发弃票提示')
  const settle = ctx.markdowns().find((m) => m.content.includes('弃票：'))
  assert.ok(settle, '结算消息里应有弃票')
  assert.match(settle.content, /弃票：1号/)
  assert.match(settle.content, /这轮没有人投票/)
})

test('发言记录带阶段，表情包替换成占位文本', () => {
  const { room } = setup(5)
  room.settings.recordHistory = true
  room.recordSpeech('u1', '我先说一句')
  room.recordSpeech('u1', '<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">')
  assert.deepEqual(room.getHistory(1)?.items.map((h) => `${h.phase}|${h.text}`), [
    '发言|我先说一句',
    '发言|[动画表情]',
  ])

  passAll(room)
  room.recordSpeech('u1', '投票期间说的')
  assert.equal(room.getHistory(1)?.items.at(-1)?.phase, '投票')
})


test('公开票型结算：按人分行的投票明细 + 分隔线', () => {
  const { ctx, room } = setup(5)
  passAll(room)
  room.castVote('u1', 2)
  room.castVote('u2', 2)
  room.castVote('u3', 2)
  room.castVote('u4', 3)
  room.castVote('u5', 3)
  const msg = ctx.markdowns().find((m) => m.content.includes('投票明细：'))
  assert.ok(msg)
  assert.match(msg.content, /2号 得3票 <-- 1号，2号，3号。/)
  assert.match(msg.content, /3号 得2票 <-- 4号，5号。/)
  assert.match(msg.content, /----------/)
  assert.match(msg.content, /2号 .* 得 3 票，出局。/)
})

test('昵称未知时加入公告用 @ 代替占位名', () => {
  const ctx = new FakeCtx()
  const room = new GameRoom('g6', ctx, () => 0, (seats) => seats)
  room.open({ openid: 'u1', nickname: '房主' }, 'm1')
  room.join('u2', '玩家0BDB', 'm2')
  const msg = ctx.markdowns().at(-1)
  assert.match(msg?.content ?? '', /^2号 <qqbot-at-user id="u2" \/> 加入/)
  assert.equal((msg?.content ?? '').includes('玩家0BDB'), false)
})

test('超时会 @ 本人提醒，退出提示只用座位号', () => {
  const started = setup(4)
  started.ctx.advance(60_000)
  const timeoutMsg = started.ctx.markdowns().find((m) => m.content.includes('超时未发言'))
  assert.match(timeoutMsg?.content ?? '', /^<qqbot-at-user id="u1" \/> 1号 超时未发言/)

  const { ctx, room } = setupUnstarted()
  room.join('u3', '玩家3', 'm3')
  room.leave('u2', 'm4')
  assert.equal(ctx.lastText(), '2号 退出，当前 2 人。')
})


test('顺序发言每轮都会打乱顺序（自由发言不打乱）', () => {
  const ctx = new FakeCtx()
  const room = new GameRoom('g9', ctx, () => 0.5, (seats) => [...seats].reverse())
  room.open({ openid: 'u1', nickname: '房主' }, 'm1')
  for (let i = 2; i <= 4; i += 1) room.join(`u${i}`, `玩家${i}`, `m${i}`)
  room.startByHost('u1', 'm-start')
  assert.deepEqual(room.order, [4, 3, 2, 1], '第一轮按倒序（注入的 shuffle）')

  passAll(room)
  voteAll(room, 2)
  assert.deepEqual(room.order, [4, 3, 1], '下一轮对存活玩家重新打乱（2 号已出局）')
})

test('发身份按钮：2 字词一行最多 4 个，3 字词一行最多 3 个', async () => {
  const { buildKeyboard } = await import('../src/qq/keyboard.ts')
  const make = (words: string[]): number[] => {
    const rows = buildKeyboard(words.map((w, i) => ({
      id: `id_${i}`, label: String(i + 1), data: `id:${i}`, visitedLabel: w,
      rowBreak: i > 0 && i % (Math.max(...words.map((x) => x.length)) <= 2 ? 4 : 3) === 0,
    })))?.content.rows ?? []
    return rows.map((r) => r.buttons.length)
  }
  assert.deepEqual(make(['苹果', '雪梨', '可乐', '雪碧', '豆浆']), [4, 1])
  assert.deepEqual(make(['冰淇淋', '雪糕', '三明治', '汉堡']), [3, 1])
})


test('弃票按钮：全员弃票则无人出局进入下一轮', () => {
  const { ctx, room } = setup(4)
  passAll(room)
  for (const p of room.players) room.castVote(p.openid, 0)
  assert.equal(room.players.every((p) => p.alive), true)
  assert.equal(room.round, 2)
  const msg = ctx.markdowns().find((m) => m.content.includes('全部弃票'))
  assert.ok(msg, '应提示全部弃票')
  assert.match(msg.content, /弃票：1号、2号、3号、4号/)
})

test('弃票与投票混投：弃票计入弃票行，不参与票数排序', () => {
  const { ctx, room } = setup(5)
  passAll(room)
  room.castVote('u1', 2)
  room.castVote('u2', 2)
  room.castVote('u3', 0)
  room.castVote('u4', 3)
  room.castVote('u5', 3)
  const msg = ctx.markdowns().find((m) => m.content.includes('投票明细：'))
  assert.ok(msg)
  assert.match(msg.content, /2号 得2票 <-- 1号，2号。/)
  assert.match(msg.content, /3号 得2票 <-- 4号，5号。/)
  assert.match(msg.content, /弃票：3号。/)
})


test('补发身份：只回一条只有本人按钮的消息', () => {
  const { ctx, room } = setup(5)
  room.reissueIdentity('u3', 'm-r')
  const msg = ctx.markdowns().at(-1)
  assert.match(msg?.content ?? '', /^<qqbot-at-user id="u3" \/> 你的身份/)
  assert.equal(msg?.buttons?.length, 1)
  assert.deepEqual(msg?.buttons?.[0]?.allowed, ['u3'])
  assert.equal(msg?.buttons?.[0]?.visitedLabel, room.bySeat(3)?.word)
})

test('补发身份：开局前只提示，不发按钮', () => {
  const { ctx, room } = setupUnstarted()
  room.reissueIdentity('u2', 'm-r')
  assert.match(ctx.markdowns().at(-1)?.content ?? '', /游戏还没开始/)
})


function setupAgent(n = 5): { ctx: FakeCtx; room: GameRoom } {
  const ctx = new FakeCtx()
  const room = new GameRoom('ga', ctx, () => 0, (seats) => seats)
  room.open({ openid: 'u1', nickname: '房主' }, 'm1')
  room.addAgent('大肥鱼') // 2 号
  for (let i = 2; i <= n - 1; i += 1) room.join(`u${i}`, `玩家${i}`, `m${i}`)
  room.startByHost('u1', 'm-start')
  return { ctx, room }
}

test('AI 玩家：自动入座、身份按钮只发给人类、名单里显示（AI）', () => {
  const { ctx, room } = setupAgent(5)
  const agent = room.agentPlayer
  assert.ok(agent)
  assert.equal(agent.seat, 2)
  assert.equal(agent.kind, 'agent')
  assert.deepEqual(agent.openid, 'agent:大肥鱼')

  const identity = ctx.markdowns().find((m) => m.content.includes('本局词组'))
  assert.ok(identity)
  assert.equal(identity.buttons?.filter((b) => b.data?.startsWith('id:')).length, 4, '只有 4 个人类按钮')
  assert.equal(identity.buttons?.some((b) => b.data === 'id:2'), false, 'AI 没有身份按钮')
  assert.match(identity.content, /2号：大肥鱼（AI）/)
})

test('AI 玩家：只能在自己回合发言，发言会代发到群里并进 transcript', () => {
  const { ctx, room } = setupAgent(5)
  const agent = room.agentPlayer
  assert.ok(agent)
  assert.equal(room.agentSay(agent.openid, '我先说').ok, false)
  assert.equal((room.agentSay(agent.openid, '我先说') as { error?: string }).error, 'not_your_turn')

  room.pass('u1', 'm2')
  const result = room.agentSay(agent.openid, '我觉得 4 号有点急<@123>')
  assert.equal(result.ok, true)
  const msg = ctx.markdowns().find((m) => m.content.includes('（AI）：'))
  assert.match(msg?.content ?? '', /^2号 大肥鱼（AI）：我觉得 4 号有点急/)
  assert.equal(msg?.content.includes('<@123>'), false, 'AI 发言里的 mention 标签会被清掉')
  assert.equal(room.publicTranscript.at(-1)?.seat, 2)

  assert.equal(room.agentPass(agent.openid).ok, true)
  assert.equal(room.order[room.speakerIdx], 3)
})

test('AI 玩家：快照只给自己的词，投票/弃票可用', () => {
  const { room } = setupAgent(5)
  const agent = room.agentPlayer
  assert.ok(agent)
  passAll(room)
  assert.equal(room.phase, 'voting')

  const snap = room.agentSnapshot() as Record<string, unknown>
  assert.equal(snap.word, agent.word)
  assert.equal(snap.voteMode, 'public')
  assert.equal(snap.yourTurn, true)
  assert.equal(Array.isArray(snap.voteCandidates), true)
  assert.equal((snap.alive as Array<{ seat: number }>).length, 5)

  assert.equal(room.agentVote(agent.openid, 0).ok, true)
  assert.equal(room.votes.get(agent.seat), 0)
  assert.equal((room.agentSnapshot() as Record<string, unknown>).yourTurn, false, '投完票就不再催')
})


test('每局最多一只 AI 玩家', () => {
  const ctx = new FakeCtx()
  const room = new GameRoom('gai', ctx, () => 0, (seats) => seats)
  room.open({ openid: 'u1', nickname: '房主' }, 'm1')
  assert.ok(room.addAgent('大肥鱼'))
  assert.equal(room.addAgent('大肥鱼2'), null)
  assert.equal(room.players.filter((p) => p.kind === 'agent').length, 1)
})


test('加入阶段可以踢出 AI 玩家，座位重新编号', () => {
  const ctx = new FakeCtx()
  const room = new GameRoom('gak', ctx, () => 0, (seats) => seats)
  room.open({ openid: 'u1', nickname: '房主' }, 'm1')
  room.addAgent('大肥鱼')
  room.join('u2', '玩家2', 'm2')
  assert.equal(room.bySeat(2)?.kind, 'agent')
  assert.equal(room.removeAgent(), true)
  assert.equal(room.agentPlayer, undefined)
  assert.equal(room.players.length, 2)
  assert.deepEqual(room.players.map((p) => p.seat), [1, 2])
  assert.match(ctx.lastText(), /已被踢出，当前 2 人/)
  assert.equal(room.removeAgent(), false, '没有肥鱼时返回 false')
})

test('开局后不能踢出 AI 玩家', () => {
  const { room } = setupAgent(5)
  assert.equal(room.removeAgent(), false)
  assert.ok(room.agentPlayer)
})


test('确认过：旧按钮也能生效；非当前发言者会收到提示', () => {
  const { ctx, room } = setup(4)
  room.promptPass('u1', 'm1')
  room.confirmPass('u1', '999', 'ev')
  assert.equal(room.speakerIdx, 1, '只要轮到本人，旧按钮也生效')
  assert.match(ctx.lastText(), /已确认跳过发言/)

  room.promptPass('u1', 'm2')
  assert.equal(room.speakerIdx, 1, '还没轮到 u1，不应推进')
  assert.match(ctx.markdowns().at(-1)?.content ?? '', /还没轮到你/)
})


test('AI 复盘数据：含所有人的词/身份、投票与出局记录，且不含昵称', () => {
  const { room } = setupAgent(5)
  passAll(room)
  voteAll(room, 2)
  const recap = room.recapSnapshot() as Record<string, unknown>
  const players = recap.players as Array<Record<string, unknown>>
  assert.equal(players.length, 5)
  assert.ok(players.every((p) => typeof p.id === 'string' && typeof p.word === 'string'))
  assert.equal(JSON.stringify(recap).includes('玩家'), false, '复盘里不应出现昵称')
  const votes = recap.votes as Array<Record<string, unknown>>
  assert.ok(votes.length >= 5)
  assert.equal(votes[0]?.voter, 'u1')
  const deaths = recap.deaths as Array<Record<string, unknown>>
  assert.equal(deaths.length, 1)
  assert.equal(deaths[0]?.seat, 2)
})


test('隐藏票型：结算不展示弃票，也不向 AI 透露票数', () => {
  const ctx = new FakeCtx()
  const room = new GameRoom('gh', ctx, () => 0, (seats) => seats)
  room.open({ openid: 'u1', nickname: '房主' }, 'm1')
  room.toggleConfig('u1', 'vote', 'ev') // 隐藏
  room.addAgent('大肥鱼')
  for (let i = 2; i <= 4; i += 1) room.join(`u${i}`, `玩家${i}`, `m${i}`)
  room.startByHost('u1', 'm-start')
  passAll(room)
  room.castVote('u1', 3)
  room.castVote('u2', 3)
  room.castVote('u3', 0)
  room.castVote('u4', 0)
  room.castVote(room.agentPlayer?.openid ?? '', 0)
  const settle = ctx.markdowns().find((m) => m.content.includes('出局。'))
  assert.ok(settle)
  assert.equal(settle.content.includes('弃票'), false, '隐藏票型不应出现弃票名单')

  const snap = room.agentSnapshot() as Record<string, unknown>
  const deaths = snap.deaths as Array<Record<string, unknown>>
  assert.equal(deaths.length, 1)
  assert.equal(deaths[0]?.votes, undefined, '隐藏票型下 AI 也不应拿到票数')
  assert.equal(deaths[0]?.voters, undefined)
})
