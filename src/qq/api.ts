/** QQ 开放平台 OpenAPI 的最小封装（零依赖，靠 Node 内置 fetch） */
const DEFAULT_API_BASE = 'https://api.bot.qq.com'
const LEGACY_API_BASE = 'https://api.sgroup.qq.com'
const TOKEN_HOSTS = ['https://bots.qq.com', DEFAULT_API_BASE]

export interface ApiResult<T = unknown> {
  ok: boolean
  status: number
  json: T | null
  errors: string[]
}

export interface MessageBody {
  msg_type: number
  content?: string
  markdown?: { content: string }
  keyboard?: unknown
  msg_id?: string
  msg_seq?: number
  event_id?: string
}

export class QQApi {
  private readonly appId: string
  private readonly appSecret: string
  private readonly base: string
  private tokenValue = ''
  private tokenExpireAt = 0

  constructor(appId: string, appSecret: string, base = process.env.QQ_API_BASE || DEFAULT_API_BASE) {
    this.appId = appId
    this.appSecret = appSecret
    this.base = base
  }

  async accessToken(force = false): Promise<string> {
    if (!force && this.tokenValue && this.tokenExpireAt - 60_000 > Date.now()) return this.tokenValue
    const errors: string[] = []
    for (const host of TOKEN_HOSTS) {
      try {
        const res = await fetch(`${host}/app/getAppAccessToken`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ appId: this.appId, clientSecret: this.appSecret }),
          signal: AbortSignal.timeout(15_000),
        })
        const json = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null
        if (json?.access_token) {
          this.tokenValue = json.access_token
          this.tokenExpireAt = Date.now() + (Number(json.expires_in) || 7200) * 1000
          return this.tokenValue
        }
        errors.push(`${host} → HTTP ${res.status}`)
      } catch (err) {
        errors.push(`${host} → ${(err as Error).message}`)
      }
    }
    throw new Error(`获取 access_token 失败：${errors.join('; ')}`)
  }

  async call<T = unknown>(path: string, options: { method?: string; body?: unknown } = {}): Promise<ApiResult<T>> {
    const token = await this.accessToken()
    const errors: string[] = []
    for (const base of [this.base, LEGACY_API_BASE]) {
      try {
        const res = await fetch(`${base}${path}`, {
          method: options.method ?? 'GET',
          headers: { Authorization: `QQBot ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          signal: AbortSignal.timeout(20_000),
        })
        const text = await res.text()
        let json: T | null = null
        try {
          json = text ? (JSON.parse(text) as T) : null
        } catch {
          json = null
        }
        const errCode = (json as { err_code?: number } | null)?.err_code
        const ok = res.ok && (errCode === undefined || errCode === 0)
        if (!ok) errors.push(`${base}${path} → HTTP ${res.status} err_code=${errCode ?? '-'}`)
        if (ok || res.status === 401 || res.status === 403) return { ok, status: res.status, json, errors }
      } catch (err) {
        errors.push(`${base}${path} → ${(err as Error).message}`)
      }
    }
    return { ok: false, status: 0, json: null, errors }
  }

  async sendGroup(groupOpenid: string, body: MessageBody): Promise<ApiResult> {
    return this.call(`/v2/groups/${encodeURIComponent(groupOpenid)}/messages`, { method: 'POST', body })
  }

  /** 群成员信息（白名单能力；失败返回 null，调用方自己兜底） */
  async memberInfo(groupOpenid: string, memberOpenid: string): Promise<{ username?: string; member_role?: string } | null> {
    const r = await this.call<{ username?: string; member_role?: string }>(
      `/v2/groups/${encodeURIComponent(groupOpenid)}/members/${encodeURIComponent(memberOpenid)}`,
    )
    return r.ok ? r.json : null
  }

  async ackInteraction(interactionId: string, code = 0): Promise<ApiResult> {
    return this.call(`/interactions/${encodeURIComponent(interactionId)}`, { method: 'PUT', body: { code } })
  }

  async gateway(): Promise<string> {
    const r = await this.call<{ url?: string }>('/gateway/bot')
    if (r.ok && r.json?.url) return r.json.url
    throw new Error(`获取网关地址失败：${r.errors.join('; ')}`)
  }
}
