# celest-bot · QQ 群「谁是卧底」

QQ 官方机器人实现的群内「谁是卧底」：房主开局、按钮配置、群内按钮发身份、顺序/自由发言、按钮投票、加时报底。

- 运行时：**Node 24+**（直接跑 TypeScript，零构建、零运行时依赖）
- 部署：单进程长驻（systemd），一台 2C2G 小机器足够
- 设计：`src/core/` 是纯状态机（不碰网络/时钟），`src/qq/` 只做 QQ I/O，单测用假时钟覆盖平票、加时、挂机、胜负

平台能力验证结论（按钮只能挂 markdown、`event_id` 用网关 root id 等）见 [spike/FINDINGS.md](spike/FINDINGS.md)。

## 目录

```
data/words.json        词库（**不入 git**，部署时单独提供；见下方「词库」）
src/core/room.ts       纯状态机：加入/配置/发身份/发言/投票/结算/胜负
src/core/words.ts      词库读取与随机
src/qq/api.ts          access_token、发消息、应答互动
src/qq/gateway.ts      网关长连接（心跳 + 重连）
src/qq/keyboard.ts     按钮 → 内联键盘（5 个一行）
src/bot/service.ts     事件 → 房间动作 → 按序发送（被动优先、失败转主动）
src/agent/api.ts       AI 玩家用的窄 HTTP 接口（127.0.0.1 + Bearer token）
src/main.ts            入口
player/                AI 玩家侧脚本（只拷贝这一目录，不含 bot 代码）
test/                  状态机 / Agent API / 词库单测
spike/                 能力验证探针（一次性工具）
```

## 指令

| 指令 | 说明 |
| --- | --- |
| `@机器人 /谁是卧底` | 开一局，发起人成为房主 |
| `@机器人 /加入` | 加入当前房间（4~10 人）；也可以点开局消息里的「加入」按钮 |
| `@机器人 /加入肥鱼` | 房主在加入阶段叫一只 AI 玩家（每局最多一只；按群白名单开放） |
| `@机器人 /踢出肥鱼` | 房主在加入阶段把 AI 玩家移出房间 |
| `@机器人 /退出` | 加入阶段退出；房主退出会转让房主 |
| `@机器人 /开始` | 房主提前开始（4 人起） |
| `@机器人 /结束` | 房主强制结束（debug 用，直接公布所有人身份） |
| `@机器人 /过` | 发言阶段表示说完了；自由发言也要显式过。不 @ 只发「过」会收到带确认按钮的提醒 |
| `@机器人 /发言记录 3` | 查看 3 号本局发言（房主需开启「记录」，纯内存、结算清空） |
| `@机器人 /补发身份` | 重新发一条只有自己身份按钮的消息（发身份消息里也有「补发身份」指令按钮） |
| `@机器人 /帮助` | 指令列表 |

不需要指令的部分：点开局消息里的「玩法」按钮可直接打开[帮助文档](docs/HELP.md)（腾讯文档在线版）；房主点「票型 / 发言 / 主题 / 记录」按钮改配置（可反复点，每次回一条“房主已调整…”；主题会单发一条可选列表，含「随机」）；投票阶段点编号按钮投票（投票成功不回复消息，按钮会变成「已投」；超时弃票会汇总进结算消息）；发身份点自己编号的按钮看词（按钮文字就是词本身）。公开票型会在结算时把「谁投给谁」和出局结果放在同一条消息里。

## 待办 / 已知粗糙点

- [ ] **按钮 UI 实测**：一行按钮数目前按最长词粗估（2 字→5 个/行，3 字→4 个，4 字→3 个）。需要实测不同词长下 `visited_label` 是否还会被省略号截断，再定精确规则。
- [ ] 加入按钮的昵称来自群成员信息接口（白名单能力），取不到时显示“玩家xxxx”。
- [ ] 词组难度分级（目前按 5 个主题均分，各 20 组）。
- [ ] 发言记录目前按「第 N 轮 · 阶段（发言/自由发言/加时发言/投票/加时投票）」展示，表情包记为 `[动画表情]`。
- [ ] 帮助文档（[docs/HELP.md](docs/HELP.md)）上传腾讯文档后，在开局消息里加 `action.type=0` 跳转按钮。
- [ ] 私聊发身份（暂不做，群按钮体验已够用）。

## 词库

`data/words.json` 不再提交到仓库（历史提交里仍有旧版本，不再处理）。本地开发直接放在 `data/words.json`；
生产环境建议放 `/etc/celest-bot/words.json`（`chmod 600`，属主为运行 bot 的用户），并用环境变量指定：

```bash
CELEST_WORDS_FILE=/etc/celest-bot/words.json
```

词库是纯数据，不影响 `npm test`/`tsc`，但本地跑测试也需要这份文件存在。

## 运行

```bash
# 依赖只用于类型检查，运行时不需要
npm install

# 类型检查 / 单测
npm run typecheck
npm test

# 本地跑（读 ../env-secrets.sh 里的 QQ_BOT_APP_ID / QQ_BOT_APP_SECRET）
node src/main.ts --env-file ../env-secrets.sh
```

环境变量：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `QQ_BOT_APP_ID` | 是 | 机器人 AppID |
| `QQ_BOT_APP_SECRET` | 是 | 机器人 AppSecret |
| `CELEST_GROUPS` | 否 | 只在这些群响应，逗号分隔的 group_openid；留空 = 所有群 |
| `CELEST_BOT_OPENID` | 否 | 机器人自己的 group member_openid；不填则首次 `@机器人 /命令` 时自动学习 |
| `QQ_API_BASE` | 否 | 默认 `https://api.bot.qq.com` |
| `CELEST_HELP_URL` | 否 | 「玩法」按钮跳转地址，默认指向腾讯文档帮助页 |
| `CELEST_WORDS_FILE` | 否 | 词库路径，默认 `data/words.json` |
| `CELEST_AGENT_ENABLED` | 否 | `1` 时启动 Agent API；AI 通过 `/加入肥鱼` 入座 |
| `CELEST_AGENT_NAME` | 否 | AI 玩家显示名，默认「大肥鱼」 |
| `CELEST_AGENT_TOKEN` | 否 | Agent API 的 Bearer token（启用时必填） |
| `CELEST_AGENT_PORT` | 否 | Agent API 端口，默认 8790，只绑 127.0.0.1 |
| `CELEST_AGENT_GROUPS` | 否 | 允许 `/加入肥鱼` 的群 openid，逗号分隔（按群放通，便于以后每群单独配 key） |

## AI 玩家（可选）

设计见 [docs/design-agent-player.md](docs/design-agent-player.md)。开启后，在允许的群里用 `@机器人 /加入肥鱼` 把 AI 拉进当前房间（每局最多一只）：

- AI 不连 QQ、不点按钮；它的词只通过 `GET /agent/state` 下发（只含自己的词），发言由 bot 代发为「3号 大肥鱼（AI）：…」；
- 接口只绑 `127.0.0.1`，Bearer token 鉴权，带 `seq` 幂等；没有查询他人词的端点；
- 玩家侧脚本在 [player/](player/)，只包含 `supervisor.mjs`、`prompt.md` 和 systemd 单元，不接触 bot 仓库与词库。

## 部署（systemd）

```bash
sudo mkdir -p /opt/celest-bot /etc/celest-bot
sudo rsync -a --exclude node_modules --exclude spike/logs ./ /opt/celest-bot/
sudo install -m 600 /dev/null /etc/celest-bot/env   # 写入 QQ_BOT_APP_ID / QQ_BOT_APP_SECRET / CELEST_GROUPS
sudo cp deploy/celest-bot.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now celest-bot
sudo journalctl -u celest-bot -f
```

`Restart=always` 兜住崩溃；进程退出即弃局（本实现不持久化对局）。

## 消息模式（按群不同）

「接收所有消息」是**群主在群设置里按机器人开的**，不是机器人全局能力：

- 开了的群：所有消息走 `GROUP_MESSAGE_CREATE`，未 @ 的「过」确认、完整发言记录、聊天解除挂机、昵称即时更正都可用；
- 没开的群：只收 `GROUP_AT_MESSAGE_CREATE`，以上四项退化，其余（开局/加入/身份/发言流程/投票/结算/配置按钮）不受影响。

服务启动时会为每个群打一条 `消息模式：全量 / 仅 @` 的日志。

## 已知限制

- 同一 AppID 只允许一条网关连接：本服务与 `qq-doc-group-automation` 的定时推送可以共存（后者不连网关），但不能再起第二个 celest-bot。
- 不持久化：重启/崩溃即丢局。
- 被动回复每个 `msg_id` 最多 5 次，发满后自动转主动消息（单群每天 1000 条上限）。
- 群聊 @ 与按钮都依赖 markdown 消息；纯文本消息无法挂按钮。
