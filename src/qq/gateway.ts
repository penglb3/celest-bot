import type { QQApi } from './api.ts'

export const INTENT_GROUP_AND_C2C = 1 << 25
export const INTENT_INTERACTION = 1 << 26

interface GatewayPayload {
  op: number
  d?: Record<string, unknown>
  s?: number | null
  t?: string
  id?: string
}

export interface GatewayHandlers {
  onDispatch: (eventName: string, data: Record<string, unknown>, rootEventId?: string) => void
  onReady?: () => void
  log?: (line: string) => void
}

/** QQ 网关长连接：心跳 + 自动重连（不做 resume，重连后重新 READY） */
export class Gateway {
  private readonly api: QQApi
  private readonly handlers: GatewayHandlers
  private readonly intents: number
  private ws: WebSocket | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private stopped = false
  private attempts = 0
  private seq: number | null = null

  constructor(api: QQApi, handlers: GatewayHandlers, intents = INTENT_GROUP_AND_C2C | INTENT_INTERACTION) {
    this.api = api
    this.handlers = handlers
    this.intents = intents
  }

  private log(line: string): void {
    this.handlers.log?.(line)
  }

  async start(): Promise<void> {
    this.stopped = false
    await this.connect()
  }

  stop(): void {
    this.stopped = true
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.heartbeatTimer = null
    this.reconnectTimer = null
    this.ws?.close()
    this.ws = null
  }

  private async connect(): Promise<void> {
    if (this.stopped) return
    try {
      const url = await this.api.gateway()
      const ws = new WebSocket(url)
      this.ws = ws
      ws.onopen = () => this.log('网关已连接')
      ws.onmessage = (ev) => this.onMessage(String(ev.data))
      ws.onerror = () => this.log('网关出错')
      ws.onclose = (ev) => {
        this.log(`网关断开 code=${ev.code}，准备重连`)
        this.scheduleReconnect()
      }
    } catch (err) {
      this.log(`连接网关失败：${(err as Error).message}`)
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
    this.attempts += 1
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.attempts, 5))
    this.log(`${delay}ms 后重连`)
    this.reconnectTimer = setTimeout(() => {
      void this.connect()
    }, delay)
  }

  private onMessage(raw: string): void {
    let payload: GatewayPayload
    try {
      payload = JSON.parse(raw) as GatewayPayload
    } catch {
      return
    }
    const { op, d, t, id } = payload
    if (typeof payload.s === 'number') this.seq = payload.s

    if (op === 10) {
      const interval = Number((d as { heartbeat_interval?: number } | undefined)?.heartbeat_interval) || 30_000
      this.attempts = 0
      this.log(`hello：心跳 ${interval}ms`)
      const beat = () => {
        try {
          this.ws?.send(JSON.stringify({ op: 1, d: this.seq }))
        } catch {
          /* ignore */
        }
      }
      beat()
      this.heartbeatTimer = setInterval(beat, interval)
      void this.identify()
      return
    }
    if (op === 0 && t) {
      if (t === 'READY') this.handlers.onReady?.()
      this.handlers.onDispatch(t, (d ?? {}) as Record<string, unknown>, id)
      return
    }
    if (op === 7) {
      this.log('服务端要求重连')
      this.ws?.close()
      return
    }
    if (op === 9) {
      this.log(`invalid session：${JSON.stringify(d)}`)
      this.ws?.close()
    }
  }

  private async identify(): Promise<void> {
    try {
      const token = await this.api.accessToken()
      this.ws?.send(JSON.stringify({
        op: 2,
        d: { token: `QQBot ${token}`, intents: this.intents, shard: [0, 1], properties: {} },
      }))
    } catch (err) {
      this.log(`identify 失败：${(err as Error).message}`)
    }
  }
}
