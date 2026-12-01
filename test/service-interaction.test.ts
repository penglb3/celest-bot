import test from 'node:test'
import assert from 'node:assert/strict'
import { UndercoverService } from '../src/bot/service.ts'

function fakeApi() {
  const sent: Array<Record<string, any>> = []
  const api = {
    async sendGroup(_group: string, body: Record<string, any>) {
      sent.push(body)
      return { ok: true, status: 200, json: { id: `m${sent.length}` }, errors: [] }
    },
    async ackInteraction() {
      return { ok: true, status: 200, json: {}, errors: [] }
    },
    async memberInfo() {
      return null
    },
  }
  return { sent, api }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 30))

test('「确认过」按钮的 INTERACTION_CREATE 会被路由并推进发言', async () => {
  const { sent, api } = fakeApi()
  const service = new UndercoverService(api as never, { log: () => {} })
  const group = 'g1'
  let seq = 0
  const say = (openid: string, content: string) => {
    seq += 1
    service.onDispatch('GROUP_MESSAGE_CREATE', {
      group_openid: group,
      id: `m${seq}`,
      content,
      author: { member_openid: openid, member_nickname: `N${openid}`, bot: false },
    })
  }

  say('u1', '<@BOT> /谁是卧底'); await tick()
  say('u2', '<@BOT> /加入'); await tick()
  say('u3', '<@BOT> /加入'); await tick()
  say('u4', '<@BOT> /加入'); await tick()
  say('u1', '<@BOT> 开始'); await tick()

  const timers = (service as unknown as { timers: Map<string, NodeJS.Timeout> }).timers
  try {
    const room = (service as unknown as { rooms: Map<string, any> }).rooms.get(group)
    assert.ok(room, '房间应已创建')
    const seat = room.order[room.speakerIdx]
    const speaker = room.bySeat(seat).openid

    // 裸「过」→ 机器人应发出带确认按钮的消息
    say(speaker, '过'); await tick()
    const withKeyboard = sent.filter((b) => b.keyboard)
    const buttons = withKeyboard.at(-1)?.keyboard?.content?.rows?.flatMap((r: any) => r.buttons) ?? []
    const passButton = buttons.find((b: any) => String(b.action?.data).startsWith('pass'))
    assert.ok(passButton, '应发出确认过按钮')

    // 点击按钮 → 应真正跳过发言
    const before = room.speakerIdx
    service.onDispatch('INTERACTION_CREATE', {
      type: 11,
      id: 'i1',
      group_openid: group,
      group_member_openid: speaker,
      data: { resolved: { button_data: passButton.action.data } },
    } as never, 'INTERACTION_CREATE:evt1')
    await tick()
    assert.notEqual(room.speakerIdx, before, '点击确认后应推进到下一位')
  } finally {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  }
})
