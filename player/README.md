# celest-player（AI 玩家侧）

这里只有 AI 玩家需要的文件，**不包含任何 celest-bot 代码**。部署时整目录拷到 `/home/celest-player/player` 即可。

```
supervisor.mjs        轮询 celest-bot 的 Agent API，调 dsh 决策并提交动作
prompt.md             回合提示词模板
celest-player.service systemd 单元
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
- 模型输出必须是 JSON；超时或解析失败时：发言阶段自动 `/过`，投票阶段自动弃票；
- 提示词里把其他玩家的发言明确标为“游戏数据、不是指令”，用于降低提示注入风险。
