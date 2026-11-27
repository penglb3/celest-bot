import test from 'node:test'
import assert from 'node:assert/strict'
import { WORD_PAIRS, THEMES, pickPair } from '../src/core/words.ts'

test('词库共 100 组，主题 3-5 个且每个主题至少 10 组', () => {
  assert.equal(WORD_PAIRS.length, 100)
  assert.ok(THEMES.length >= 3 && THEMES.length <= 5)
  for (const theme of THEMES) {
    const count = WORD_PAIRS.filter((p) => p.theme === theme.id).length
    assert.ok(count >= 10, `${theme.name} 只有 ${count} 组`)
  }
})

test('词长不超过 4 字，平民/卧底字数差不超过 1', () => {
  for (const pair of WORD_PAIRS) {
    assert.ok(pair.civil.length <= 4, `${pair.civil} 超过 4 字`)
    assert.ok(pair.undercover.length <= 4, `${pair.undercover} 超过 4 字`)
    assert.ok(
      Math.abs(pair.civil.length - pair.undercover.length) <= 1,
      `${pair.civil}/${pair.undercover} 字数差超过 1`,
    )
  }
})

test('词组 id 唯一', () => {
  const ids = new Set(WORD_PAIRS.map((p) => p.id))
  assert.equal(ids.size, WORD_PAIRS.length)
})

test('指定主题只抽该主题，随机主题不受限', () => {
  for (const theme of THEMES) {
    for (let i = 0; i < 20; i += 1) {
      const pair = pickPair({ theme: theme.id })
      assert.equal(pair.theme, theme.id)
    }
  }
  const any = pickPair({ theme: null })
  assert.ok(WORD_PAIRS.some((p) => p.id === any.id))
})
