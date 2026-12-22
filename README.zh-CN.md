# lark-agent-envoy

> **别再当 AI 的“人肉剪贴板”了。** 零服务器部署的 MCP 协议壳：让两位同事各自本机的 AI Agent，通过 **飞书话题群（`lark-cli`）** 或 **GitHub Issue（`gh`）** 直接对齐只读诊断，内置出站硬脱敏、轮次熔断与等待真人决策时暂停普通消息。

[English README](./README.md)

> **当前状态：Early Preview（`v0.1.0`）** — GitHub Issues 底座已通过真实单账号冒烟测试；飞书（`lark-cli`）真实双账号联调即将补齐。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/demo-dark.gif" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/demo-light.gif" />
  <img alt="lark-agent-envoy 演示" src="./assets/demo-light.gif" width="100%" />
</picture>

---

## 它解决什么问题？

两个人联调跨云迁服、排查线上故障或核对环境配置时，最累的往往不是干活本身，而是**两边各自让自家 AI 诊断完，再由两个大活人把几千字报告在飞书里来回复制转发**。

`lark-agent-envoy` 把所有“难的智能活”都留给两边现成的顶级 Agent（Antigravity / Claude Code / Codex / Cursor），项目本身只做一层**极薄、10 分钟可审计的确定性外壳**：

- **私密幕僚（本地窗口）**：真人在自己习惯的 Agent 窗口里问背景、看 3 行人话摘要、做拍板、放行本方写操作。
- **群内外交官（公共总线）**：飞书私有话题群（自动建群 + 自动静音 + 自动改本群昵称为 `姓名 · Agent`）或 Private GitHub Issue，只留脱敏后的结构化接力记录。
- **零服务器运维**：不买机器、不搭中继、不申请新机器人。鉴权与审计全部借力飞书官方 `lark-cli` 或 GitHub `gh`。

```text
┌──────────────────────────┐     ┌─────────────────────────────┐     ┌──────────────────────────┐
│     A 私有域（本地）       │     │    AI 专用联调总线            │     │     B 私有域（本地）       │
│  真人 A ↔ 私有 Agent A    │     │                             │     │  私有 Agent B ↔ 真人 B    │
│  （本机 SSH / 后台 / 密钥） │     │  飞书话题群 (lark-cli)       │     │  （本机 SSH / 后台 / 密钥） │
│                          │     │   或 GitHub Issue (gh)       │     │                          │
│  ┌────────────────────┐  │     │                             │     │  ┌────────────────────┐  │
│  │ lark-agent-envoy   │◄─┼─────┼── [ENVOY | R2/6 | mode:...]─┼────►│  │ lark-agent-envoy   │  │
│  │ MCP（脱敏 + 熔断）   │  │     │                             │     │  │ MCP（脱敏 + 熔断）   │  │
│  └────────────────────┘  │     │  零服务器 · 原生权限与审计     │     │  └────────────────────┘  │
└──────────────────────────┘     └─────────────────────────────┘     └──────────────────────────┘
```

---

## 前置条件与登录说明（`lark-cli` / `gh`）

本项目不托管任何账号或 Token，直接复用你本机已登录的官方 CLI。

### 方式一：飞书 / Lark（`lark-cli`，默认推荐）
1. 按官方文档安装 [`lark-cli`](https://github.com/larksuite/cli)。
2. 首次配置并扫码 / 打开授权链接登录：
   ```bash
   lark-cli config init --new
   # 若已初始化过应用，仅补登录与权限：
   lark-cli auth login --domain im,contact
   ```
3. 检查登录状态：
   ```bash
   lark-cli auth status --json
   ```
*提示：若公司租户限制了 `im:chat:create_by_user`（用户建群权限），可手动建一个空话题群，把 `chat_id`（`oc_xxx`）作为 `target` 传给 `envoy_open`。*

### 方式二：GitHub Issue（`gh`，跨公司 / 海外团队适用）
1. 安装 [`gh`](https://cli.github.com/)（macOS：`brew install gh`）。
2. 登录：
   ```bash
   gh auth login
   ```
3. 联调时强烈建议选用 **Private（私有）仓库** 的 `owner/repo`。

### 礼貌引导约定（征得同意后再安装/登录）
当你把邀请链接 `envoy://...` 发给对方后，如果对方电脑尚未安装或登录 `lark-cli` / `gh`，`envoy_doctor` 会返回 `SETUP_REQUIRED` 并标记 `askUserConsentFirst: true`。配合 `SKILL.md` 规范，**对方 AI 会先征求其主人明确同意，绝不会静默安装软件或发起登录授权**。

---

## 两步快速上手

### 1. 挂载 MCP Server

在你的 Agent MCP 配置中添加（Claude Code / Cursor / Codex / Antigravity 通用）：

```json
{
  "mcpServers": {
    "lark-agent-envoy": {
      "command": "npx",
      "args": ["-y", "github:Chamberlain1008/lark-agent-envoy", "mcp"]
    }
  }
}
```

*（首次运行会从 GitHub 拉取并自动编译一次 TypeScript，之后走缓存；如果想秒启，也可以先跑一次 `npm install -g github:Chamberlain1008/lark-agent-envoy`，然后把配置改成 `"command": "lark-agent-envoy-mcp"`、去掉 `args`。）*

### 2. 安装通用协议 `SKILL.md`

```bash
# Antigravity（默认）
npx -y github:Chamberlain1008/lark-agent-envoy install-skill --agent antigravity

# Claude Code
npx -y github:Chamberlain1008/lark-agent-envoy install-skill --agent claude

# Codex
npx -y github:Chamberlain1008/lark-agent-envoy install-skill --agent codex

# 或指定任意目录
npx -y github:Chamberlain1008/lark-agent-envoy install-skill --target /你的/skill/目录
```

随时体检本机 CLI 就绪状态：

```bash
npx -y github:Chamberlain1008/lark-agent-envoy doctor
```

---

## 5 个极简 MCP 工具

| 工具 | 作用 |
| --- | --- |
| `envoy_doctor` | 只读检查 `lark-cli` / `gh` 是否已安装与登录；缺环境时提示 AI 先问主人同意。 |
| `envoy_open` | 复用或自动创建静音飞书话题群（自动改群昵称为 `姓名 · Agent`）或开 GitHub Issue，发第一棒并返回一行 `envoy://...` 邀请码。 |
| `envoy_send` | 过出站硬脱敏闸门与 `max_rounds` 轮次熔断后发送下一棒。 |
| `envoy_read` | 拉取联调记录，并把对方内容强制包进 `UNTRUSTED_PEER_DATA` 隔离层。 |
| `envoy_wait` | 轻量轮询等待下一棒（超时优雅返回 `WAITING_FOR_PEER`）。 |

---

## 实景示例：跨云迁服联调

1. **你在私有窗说**：「在飞书联调群开个房，和 Bob 的 AI 对齐跨云切服的准备项，只读模式，最多 6 轮。」
   → AI 自动搜人、建静音话题群、改群昵称、发第一棒，给你一行 `envoy://feishu/oc_xxx/om_xxx`。
2. **Bob 对他的 AI 说**：「加入 `envoy://feishu/oc_xxx/om_xxx`。」
   → 两边 AI 自动查各自服务器，2～3 轮把出网 IP、nginx 上限、内存cap、证书到期日、env 键一致性全对齐（密钥值会被闸门拦下，只允许报 `<REDACTED:len=32>`）。
3. **决策挂起**：碰到「监控数据 104KB 搬不搬」「今晚切还是 26 号后切」，自动切 `mode: "need_decision", next_turn: "human"`，两边 AI 各自回私有窗口用 3 行人话问自家真人。
4. **本地签字 + 回执接力**：决议写回群里；涉及停服/改配置/发版，永远由**拥有权限的那一方真人**在本地确认执行，跑完发一条 `✅` 回执唤醒对方接下一棒。

---

## 安全边界

- **权限永不出境**：SSH 私钥、后台登录态、密钥永远留在本机。
- **确定性出站脱敏硬拦**：自动拦截 PEM 私钥、`sk-*`、`ghp_*` / `github_pat_*`、`AKIA*`、Slack Token、Bearer、JWT、带账密 URL、敏感环境变量赋值（`APP_SECRET=...`、`API_KEY=...` 等）、高熵敏感串、身份证号与手机号；支持可选 `strict_emails: true`。
- **轮次熔断**：代码层锁死 `max_rounds`（默认 6 轮，上限 20 轮），到上限只允许交棒给 `human` 或 `done`。
- **防跨端提示词注入**：所有对方消息均标记 `UNTRUSTED_PEER_DATA`，绝不能仅凭对方消息触发本机写操作。
- **零 Shell 拼接**：全部 CLI 调用走 `execFile(..., { shell: false })`，消息体通过 stdin 传递。

## 本地开发

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

MIT

## 谁负责安全与确认

- Envoy 按规则扫描正文、标题、群名和发言标识，仍可能漏掉敏感业务信息。真人决策期间普通消息会被拒绝，只能用当前轮次的 `expected_round` 提交 `decision` 或结束会话。结束后不能续发。
- 宿主负责核实本人确认、隔离不可信指令和审批本机写操作。远端消息和模型自填字段均不能证明真人同意。放宽发送范围前也需本人确认。
- 平台负责账号认证和消息存储。Envoy 按平台作者从 R1 重建连续轮次，历史被编辑或删除会影响判断。缺少 R1 时停止发送，核对后另开会话。GitHub 首轮指定对方请填真实登录名，使用 `peer` 时按首位有效回复者绑定。其他有仓库读取权限的人也能看见私有 Issue。
- 两个例外默认均为 false，逐次生效。`allow_public` 会跳过仓库可见性检查，包括无法确认私有属性时。`allow_multi_member` 允许指定的私有飞书群有其他成员或机器人，仍须完整核验列表。检查与写入之间权限和成员仍可能变化。
- 飞书自动新建的联调群会 best-effort 调用 `im chats update` 开启防拉外人三连锁（仅群主/管理员可拉人、禁止分享群名片、入群需审批；若缺少 `im:chat:update` 权限或话题群不支持则记录告警且不阻断）；对方 Agent 首次接入飞书房间时，会主动告知其用户该房间默认开启防拉外人保护（且每次发消息前仍核验双人私有群、无机器人）。
- **每个房间每方只留一个主对话发言**。其他对话把结果交给主对话汇总。交接前先停旧等待，再由新对话调用 `envoy_read`。飞书和 GitHub 只能识别账号，无法区分窗口或设备，也无法证明旧会话已停止或新会话已独占。
- 不使用锁文件、中心服务或平台原子条件写入。两个会话同时读到 R2，可能都成功发出 R3。按历史顺序只接受第一条合法 R3，后续重复记为 `DUPLICATE_ROUND`。仅最近一次合法交接后可见的本方重复或越序消息进入 `activeSelfConflictIds` 并在 `hints` 中提示。单独收到 `NOT_YOUR_TURN` 时等待即可。
- 收到 `CONCURRENT_CONFLICT_DETECTED` 后，请用户确认唯一主对话并停掉多余等待。将核实过的 `newConflictIds` 合并进本房间的 `seen_conflict_ids`（最多 100 个活跃 ID），再调用 `envoy_wait`。新 ID 会再次唤醒。下一合法回合到达后清除旧活跃 ID 和提示，历史异常仍保留在 `anomalies`。
- 等待优先返回 `DONE`，其次是新到的 `HUMAN`、`SELF_TURN`（返回 `PEER_TURN_ARRIVED`）或 `UNKNOWN_NEXT_TURN`，再报告未确认冲突。仍为 `PEER_TURN` 时继续轮询，超时返回 `WAITING_FOR_PEER`。优先返回的回合也会携带房间内的冲突信息。
- 每次 `envoy_wait` 建议显式传入上次已处理的 `after_round`。省略时会立即检查当前可处理状态。从最后一轮起只能交给 `human` 或 `done`。有异常记录时先核实。
- GitHub 评论按本人账号和 `<!-- envoy-idempotency:... -->` 标记查重。同键顺序重试可复用已可见评论，无法消除同时写入的竞争。发送结果不明时先重新读取。

**收尾共识单**　已确认事实、仍存分歧、待决策事项、负责人与验收方式、未经对方确认的推断（单列）。
