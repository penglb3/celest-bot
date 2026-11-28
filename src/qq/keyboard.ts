import type { Button } from '../core/room.ts'

export interface KeyboardPayload {
  content: { rows: Array<{ buttons: unknown[] }> }
}

const PER_ROW = 5

/** 按钮 → 内联键盘。按钮只能挂在 markdown 消息上（实测）。 */
export function buildKeyboard(buttons: Button[]): KeyboardPayload | undefined {
  if (buttons.length === 0) return undefined
  const rows: Array<{ buttons: unknown[] }> = []
  let current: Button[] = []
  for (const b of buttons) {
    if (b.rowBreak && current.length > 0) {
      rows.push({ buttons: current.map(toPayload) })
      current = []
    }
    current.push(b)
    if (current.length >= PER_ROW) {
      rows.push({ buttons: current.map(toPayload) })
      current = []
    }
  }
  if (current.length > 0) rows.push({ buttons: current.map(toPayload) })
  return { content: { rows } }
}

function toPayload(b: Button): unknown {
  return ({
        id: b.id,
        render_data: {
          label: b.label.slice(0, 10),
          ...(b.visitedLabel ? { visited_label: b.visitedLabel.slice(0, 10) } : {}),
          style: b.style ?? 1,
        },
    action: b.command
      ? {
          type: 2,
          permission: { type: 2 },
          data: b.command,
          unsupport_tips: '当前 QQ 版本不支持指令按钮，请升级',
        }
      : b.url
      ? {
          type: 0,
          permission: { type: 2 },
          data: b.url,
          unsupport_tips: '当前 QQ 版本不支持跳转按钮，请升级',
        }
      : {
          type: 1,
          permission: b.allowed ? { type: 0, specify_user_ids: b.allowed } : { type: 2 },
          data: b.data ?? '',
          unsupport_tips: '当前 QQ 版本不支持按钮，请升级',
        },
  })
}
