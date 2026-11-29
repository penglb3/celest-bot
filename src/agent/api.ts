/**
 * 给 AI 玩家用的窄 HTTP 接口：只监听 127.0.0.1，Bearer token 鉴权。
 * 只暴露公开状态 + 自己的词；没有任何“查别人词”的端点。
 */
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'

export interface AgentHost {
  /** 长轮询：seq 变化或超时后返回快照 */
  state(since: number, waitMs: number): Promise<unknown>
  act(body: Record<string, unknown>): Promise<{ ok: boolean; error?: string }>
}

export interface AgentApiOptions {
  port: number
  token: string
  host: AgentHost
  log?: (line: string) => void
}

const MAX_BODY = 16 * 1024

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('body_too_large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

export interface AgentApiHandle {
  close: () => void
  /** 监听地址（端口传 0 时用于拿实际端口） */
  address: () => string | null
}

export function startAgentApi(options: AgentApiOptions): AgentApiHandle {
  const log = options.log ?? (() => {})
  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      log(`agent api 错误：${(err as Error).message}`)
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal' })
    })
  })

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { ok: true })
      return
    }
    if (!url.pathname.startsWith('/agent/')) {
      sendJson(res, 404, { ok: false, error: 'not_found' })
      return
    }
    const auth = req.headers.authorization ?? ''
    if (auth !== `Bearer ${options.token}`) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' })
      return
    }
    if (req.method === 'GET' && url.pathname === '/agent/state') {
      const since = Number(url.searchParams.get('since') ?? 0) || 0
      const wait = Math.min(30_000, Math.max(0, Number(url.searchParams.get('wait') ?? 15_000) || 0))
      const snapshot = await options.host.state(since, wait)
      sendJson(res, 200, snapshot)
      return
    }
    if (req.method === 'POST' && url.pathname === '/agent/act') {
      let body: Record<string, unknown>
      try {
        body = JSON.parse(await readBody(req)) as Record<string, unknown>
      } catch {
        sendJson(res, 400, { ok: false, error: 'bad_json' })
        return
      }
      const result = await options.host.act(body)
      sendJson(res, result.ok ? 200 : 409, result)
      return
    }
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
  }

  server.listen(options.port, '127.0.0.1', () => {
    log(`Agent API 已监听 127.0.0.1:${options.port}`)
  })
  server.unref()
  server.on('error', (err) => {
    log(`Agent API 启动失败：${err.message}`)
  })

  return {
    close: () => {
      server.close()
      server.closeAllConnections?.()
    },
    address: () => {
      const addr = server.address()
      return addr && typeof addr === 'object' ? `127.0.0.1:${addr.port}` : null
    },
  }
}
