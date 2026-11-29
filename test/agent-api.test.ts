import test from 'node:test'
import assert from 'node:assert/strict'
import { startAgentApi } from '../src/agent/api.ts'

const TOKEN = 'test-token'

async function start(host: { state: (since: number, wait: number) => Promise<unknown>; act: (b: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }> }) {
  const handle = startAgentApi({ port: 0, token: TOKEN, host })
  let addr = handle.address()
  for (let i = 0; i < 100 && !addr; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    addr = handle.address()
  }
  assert.ok(addr)
  return { handle, base: `http://${addr}` }
}

test('Agent API：health、鉴权、state、act', async () => {
  const calls: Array<Record<string, unknown>> = []
  const { handle, base } = await start({
    state: async () => ({ inGame: false, seq: 7 }),
    act: async (body) => { calls.push(body); return { ok: true } },
  })
  try {
    const health = await fetch(`${base}/health`)
    assert.equal(health.status, 200)

    const denied = await fetch(`${base}/agent/state`)
    assert.equal(denied.status, 401)

    const state = await fetch(`${base}/agent/state?since=6&wait=0`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    assert.equal(state.status, 200)
    assert.deepEqual(await state.json(), { inGame: false, seq: 7 })

    const act = await fetch(`${base}/agent/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'pass' }),
    })
    assert.equal(act.status, 200)
    assert.equal(calls.length, 1)
  } finally {
    handle.close()
  }
})

test('Agent API：错误 JSON 与失败动作返回 4xx', async () => {
  const { handle, base } = await start({
    state: async () => ({ inGame: false, seq: 0 }),
    act: async () => ({ ok: false, error: 'not_in_game' }),
  })
  try {
    const bad = await fetch(`${base}/agent/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '{oops',
    })
    assert.equal(bad.status, 400)

    const failed = await fetch(`${base}/agent/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'say', text: 'hi' }),
    })
    assert.equal(failed.status, 409)
    assert.deepEqual(await failed.json(), { ok: false, error: 'not_in_game' })
  } finally {
    handle.close()
  }
})
