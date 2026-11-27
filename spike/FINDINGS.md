# QQ 群机器人能力验证结论（2026-11-26 实测）

验证工具：[`spike/probe.mjs`](probe.mjs)（零依赖，`node spike/probe.mjs --env-file ../env-secrets.sh --group <group_openid>`）。
测试群：BSC游戏/文字和聊天类（26 人），api 域名 `https://api.bot.qq.com`。

## 一、结论速览

| 能力 | 实测结果 | 对实现的影响 |
| --- | --- | --- |
| 群消息推送 | 本群开了「接收所有消息」（**按群配置**），**所有**群消息走 `GROUP_MESSAGE_CREATE`；没开的群只收 `GROUP_AT_MESSAGE_CREATE` | 两种事件都要处理；全量群里要自己从 content 里的 `<@openid>` 判断是否 @ 了机器人 |
| 按钮消息 | **只能挂在 markdown 消息上**；纯文本 + `keyboard` 发送成功但客户端不渲染 | 所有带按钮的消息一律 `msg_type=2` |
| 按钮布局 | 10 个按钮 / 2 行 5 列正常 | 10 人局一屏放得下 |
| 按钮权限 | `permission.type=0` + `specify_user_ids` 生效；无权限者点击直接提示「无权限操作」 | 身份/投票按钮可以精确到人 |
| 无权限点击 | **客户端拦截，不发事件**，也不展示 `visited_label` | 不泄漏、服务端无需兜底校验（仍建议校验一次） |
| `visited_label` | **每人本地状态**：别人点过，自己仍看到原文字 | 身份按钮方案成立 |
| 群聊 @ | 仅 markdown + `<qqbot-at-user id="member_openid" />` 能真 @ | 提醒发言要用 markdown 才弹提醒 |
| 纯文本被动回复 | 不 @，展示为引用（回复）该玩家消息 | 「安静提醒」用纯文本被动回复即可 |
| 互动应答 | `PUT /interactions/{id}`，实测 67–220ms | 3 秒窗口充足 |
| 互动后回复 | `event_id` = **网关包体最外层 root id**（形如 `INTERACTION_CREATE:<uuid>`），且**不能带 `msg_seq`** | 带上 `msg_seq` 会 `40034025 event_id无效` |

## 二、事件与字段

- intents：`GROUP_AND_C2C_EVENT (1<<25)` + `INTERACTION (1<<26)`，两者都需要。
- 群消息事件 `GROUP_MESSAGE_CREATE` 关键字段：
  - `d.id`：消息 id，用作被动回复 `msg_id`
  - `d.group_openid`、`d.author.member_openid`、`d.author.member_role`
  - `d.content`：@ 机器人时形如 `<@529FF7FD…EE86> /probe`（**@ 令牌在正文里**，没有 `mentions` 数组）
  - `d.message_scene.ext`：含 `msg_idx=REFIDX_…`（引用回复用）
- 互动事件 `INTERACTION_CREATE`：
  - `d.id`：互动 id（裸 uuid），用于 `PUT /interactions/{id}` 应答
  - `d.group_openid`、`d.group_member_openid`（谁点的）
  - `d.data.resolved.button_id` / `button_data`
  - 包体最外层 `id`：`INTERACTION_CREATE:<uuid>`，这才是被动回复的 `event_id`
- 机器人自身 `member_openid`（本群 `529FF7FD…`）只在 @ 令牌里出现；探针做了「首次 @ 时学习」。

## 三、额度与限制

- 被动回复：同一 `msg_id` **最多 5 次**、60 分钟内有效（机器人是群主/管理员时 50 次）。`event_id` 与 `msg_id` 二选一，且 `event_id` 不能带 `msg_seq`。
- 主动消息：单群 **20 qpm / 1000 条/天**，Bot 维度 60 qpm（认证后）。设计上尽量不用。
- 按钮：`label`、`visited_label` 各 **≤10 字符**；`click_limit` 已废弃（限流靠 `permission` + 业务侧记录）。
- 同一 AppID 只允许一条网关连接（社区经验，未实测）；本机与 Actions 定时推送不冲突（后者不连网关）。

## 四、未验证 / 待确认

- 私聊回复（`/v2/users/{openid}/messages` + 群 `msg_id`）需要好友关系，本次未测；身份走群内按钮，不依赖它。
- 机器人是否群管理员（决定被动回复是 5 次还是 50 次上限）。
- 键盘行数上限（只测到 2 行 10 列；10 人局够用）。
- 按钮 `group_id` 单选联动（投票改票可能用到）。

## 五、对「谁是卧底」的落地方式

1. 带按钮的消息一律 markdown；身份消息正文用 `N号：<qqbot-at-user id="…"/>` 点名，按钮只显示数字。
2. 身份按钮：`permission.type=0` + 单个 `specify_user_ids`，`visited_label` 写该玩家的词（≤10 字符）。
3. 发言提醒：默认纯文本被动回复（引用玩家消息、不 @）；需要强提醒时才 markdown + @。
4. 投票按钮：`button_data` 带目标编号；点击后 `PUT /interactions/{d.id}` 应答，再用 root `event_id` 回一条确认。
5. 自由发言 / 发言历史：全量消息模式下天然拿得到所有人发言，无需玩家 @。
6. 超时、挂机、加时全部由自己维护定时器，平台不提供。
