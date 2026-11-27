import test from 'node:test'
import assert from 'node:assert/strict'
import { splitMentions } from '../src/bot/text.ts'

test('@ 在开头/结尾/句中都能识别，正文保留', () => {
  assert.deepEqual(splitMentions('<@123> /过'), { ids: ['123'], rest: '/过' })
  assert.deepEqual(splitMentions('过<@123>'), { ids: ['123'], rest: '过' })
  assert.deepEqual(splitMentions('<@123> 过 <@456>'), { ids: ['123', '456'], rest: '过' })
  assert.deepEqual(splitMentions('普通消息'), { ids: [], rest: '普通消息' })
  assert.deepEqual(splitMentions('<@!789> 开始'), { ids: ['789'], rest: '开始' })
})
