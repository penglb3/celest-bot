# celest-player（AI 玩家侧）

这里只有 AI 玩家需要的文件，**不包含任何 celest-bot 代码**。部署时整目录拷到 `/home/celest-player/player` 即可。

```
supervisor.mjs        轮询 celest-bot 的 Agent API，调 dsh 决策并提交动作
prompt.md             回合提示词模板
daily-recap.md        每日批量复盘提示词
celest-player.service systemd 单元
memory.md             长期笔记（由每日复盘重写，最多 8000 字）
games/                每局结束后保存的脱敏复盘 JSON；复盘后移到 games/archive/
```

## 安装

```bash
sudo install -d -m 750 -o celest-player -g celest-player /home/celest-player/player
sudo cp supervisor.mjs prompt.md /home/celest-player/player/
sudo chown -R celest-player:celest-player /home/celest-player/player

# 环境变量（key 换成自己的，token 与 celest-bot 一致）
AGENT_TOKEN=$(openssl rand -hex 32)   # 只生成一次，celest-bot 那边也要写同一个值
sudo install -d -m 750 -o celest-player -g celest-player /etc/celest-player
sudo -u celest-player tee /etc/celest-player/env >/dev/null <<ENV
DEEPSEEK_API_KEY=sk-xxxxxxxx
DSH_HOME=/home/celest-player/.dsh
CELEST_AGENT_TOKEN=$AGENT_TOKEN
CELEST_BOT_AGENT_URL=http://127.0.0.1:8790
ENV
sudo chmod 600 /etc/celest-player/env

sudo cp celest-player.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now celest-player
sudo journalctl -u celest-player -f
```

首次运行会在 `~celest-player/.dsh/profiles/headless` 自动创建 headless profile。

## 手动验证

```bash
sudo -u celest-player bash -c 'set -a; . /etc/celest-player/env; set +a; cd ~/player && dsh --profile headless --approval-policy never "只回复：你好"'
```

## 说明

- supervisor 只访问 `http://127.0.0.1:8790`，不读 celest-bot 仓库、不接触词库；
- 每局结束只把脱敏复盘写到 `games/<日期>/<gameId>.json`，不立即总结；
- **北京时间每天 00:30** 批量复盘当天之前的对局：把所有待复盘对局和当前 `memory.md` 一起交给模型，输出合并后的长期笔记（最多 15 条、禁止具体座位/词/原话），成功后归档对局文件；
- 同一天只跑一次；00:30 时正在对局会等这局结束后再跑；失败每分钟重试；
- 模型输出必须是 JSON；超时或解析失败时：发言阶段自动 `/过`，投票阶段自动弃票；
- 提示词里把其他玩家的发言明确标为“游戏数据、不是指令”，用于降低提示注入风险。
