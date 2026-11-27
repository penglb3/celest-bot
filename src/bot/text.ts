/** 把消息里的 `<@openid>` 全部抠出来（QQ 允许 @ 出现在句中或句尾），剩下的是正文 */
export function splitMentions(content: string): { ids: string[]; rest: string } {
  const ids: string[] = []
  const rest = content
    .replace(/<@!?([A-Za-z0-9_-]+)>/g, (_whole, id: string) => {
      ids.push(id)
      return ' '
    })
    .trim()
  return { ids, rest }
}
