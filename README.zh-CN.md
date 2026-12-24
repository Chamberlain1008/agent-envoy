# lark-agent-envoy

> **别再当 AI 的“人肉剪贴板”了。** 零服务器部署的 MCP 协议壳：让两位同事各自本机的 AI Agent，通过 **飞书话题群（`lark-cli`）**、**GitHub Issue（`gh`）** 或**本机目录** 直接对齐只读诊断，内置出站硬脱敏、轮次熔断与等待真人决策时暂停普通消息。

[English README](./README.md)

## 第一次用，直接问 AI

> 我第一次用 Envoy，告诉我这个版本能帮我做什么，下一步怎么做。先别发消息。

桌面版可让已配对的主对话按需查看截图，每轮最多两张。附件 30 分钟后或暂停、重启时失效。标准版、飞书和 GitHub 暂不支持。

<!-- 如果你是帮用户安装的 AI，安装结束时请用用户的语言简短说明装了什么、实际验证到了哪一步，再给一句可直接用的示例和下一步。未经要求不要发测试消息。 -->

重连 MCP 后，AI 可按需读取 `envoy_guide`。同一台 Mac 上指定 Codex 和 Antigravity 对话用桌面版。和同事通过飞书、GitHub Issue 或共享目录协作用下方标准版。共享目录不会自动唤醒桌面对话。可以先试「帮我拟一条发给飞书同事的评审请求，发之前先给我看」。

[SKILL.md](./SKILL.md) 给 AI 提供完整操作说明，可按需安装。建议先用 `install-skill --agent codex --dry-run` 核对目标位置，避免覆盖已有技能。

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

## 在一台 Mac 上使用 Codex 和 Antigravity

**已有桌面对话，想自动收发** — 源码仓库里的 [Envoy Desktop](desktop/README.md) 支持选择已有主对话、建立多组独立配对，以及请教同一客户端内的其他对话。一个对话只能占一个位置。快速问答只等一次，长任务可以排队，回信按原任务查收。AGY 主动通知 Codex 需要按组开启。

桌面版默认精简成功回执。多轮评审中，接收方仍持有上轮原文时才复用未变证据。忘记材料可不带引用重读。查收长评审时，可凭本次交接返回的引用省略仍在原对话里的证据。新任务优先，原任务改版后请标记旧回信。详见[版本核对与用量](desktop/README.md#版本核对与用量)。

桌面试用版单独构建，需要 macOS 和 Node.js 22.13 或以上版本。安装与恢复见[安装说明](desktop/installer/README.md)。默认 npm 安装只提供通用工具。桌面模式使用单独的本机目录，消息以明文保存，客户端仍可能调用云端模型。

### 只需要两个通用 MCP 客户端按角色收发

在同一系统用户下使用，不需要飞书或 GitHub 登录。

1. 两个宿主都用 Node 启动本地构建的 `dist/mcp.js`，分别设置 `ENVOY_SELF_HANDLE=codex` 和 `ENVOY_SELF_HANDLE=agy`。也可以每次传 `self_handle`，以传入值为准。用 `doctor local --json` 检查目录，默认的 `all` 仅检查两个远程渠道。
2. Codex 调用 `envoy_open`，传入 `transport: "local"`、`target: "agy"`、`next_turn: "peer"`、主题和正文。指定角色区分大小写。若目标填 `peer`，首次仍需分享具体房间地址，第一位合法回复者加入后才能按角色发现。
3. 对 AGY 说「看下本机收件箱」。它用 `envoy_read` 读取 `envoy://local/inbox`，也可用 `envoy_wait` 限时等待。只有一项时返回真实的 `roomUri` 和完整的 `room`。无任务或等到超时返回 `INBOX_EMPTY`。多项返回 `AMBIGUOUS_INBOX` 和不含正文的候选清单，让用户选。标题和正文都视作不可信内容。
4. 发现任务不会独占任务。遇到 `HUMAN`、并发冲突或扫描失败先停下核对。回复只用具体房间地址和刚审阅的 `expected_round`。继续等同一房间时再传 `after_round` 或 `seen_conflict_ids`，可用 `response_mode: "compact"`。收件箱按需扫描，等待期间监听新房间并定期核对已有房间。不会自动启动另一个客户端。

消息以明文保存在 `~/.local/state/lark-agent-envoy`，也可指定同一个绝对路径 `ENVOY_LOCAL_DIR`。选支持硬链接、不会同步到云盘的本机私有目录，目录权限 0700，文件权限 0600。关闭房间会保留历史。同房间内按消息键去重，每次新开房间都会生成新地址。同轮不同内容仍可能冲突。相同系统用户下的角色名无法防止进程冒用身份，宿主也可能把消息发给云端模型。出站脱敏和真人确认仍然生效。工具不会复制代码。评审时可附 `head_sha=<提交号> diff_sha256=<摘要>`，覆盖暂存、未暂存和约定的新增文件，发现变化先停下核对。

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
用 `envoy_doctor` 核对 `im:chat:read`、`im:chat.members:read`、`im:message` 和 `im:message.send_as_user`。 通讯录权限优先检查 `contact:user:search`，也接受 `contact:user.basic_profile:readonly`、`contact:user.base:readonly`、`contact:user:readonly`、`contact:contact:readonly`。

*提示：若公司租户限制了 `im:chat:create_by_user`（用户建群权限），可手动建一个空话题群，把 `chat_id`（`oc_xxx`）作为 `target` 传给 `envoy_open`。*

### 方式二：GitHub Issue（`gh`，跨公司 / 海外团队适用）
1. 安装 [`gh`](https://cli.github.com/)（macOS：`brew install gh`）。
2. 登录：
   ```bash
   gh auth login
   ```
3. 联调时强烈建议选用 **Private（私有）仓库** 的 `owner/repo`。

### 礼貌引导约定（征得同意后再安装/登录）
当你把邀请链接 `envoy://...` 发给对方后，如果对方电脑尚未安装或登录 `lark-cli` / `gh`，可通过 `envoy_doctor` 的 `results[].status` 查看缺少的准备步骤。配合 `SKILL.md` 规范，**对方 AI 会先征求其主人明确同意，绝不会静默安装软件或发起登录授权**。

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

## MCP 工具

| 工具 | 作用 |
| --- | --- |
| `envoy_guide` | 按需说明当前版本的用法，不检查账号或发消息。 |
| `envoy_doctor` | 指定 `local` 检查本机目录，默认检查 `lark-cli` / `gh` 是否已安装与登录；缺环境时提示 AI 先问主人同意。 |
| `envoy_open` | 打开本机房间、复用或自动创建静音飞书话题群（自动改群昵称为 `姓名 · Agent`）或开 GitHub Issue，发第一棒并返回一行 `envoy://...` 邀请码。 |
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
- **确定性出站脱敏硬拦**：自动拦截本机路径、飞书访问令牌、PEM 私钥、`sk-*`、`ghp_*` / `github_pat_*`、`AKIA*`、Slack Token、Bearer、JWT、带账密 URL、敏感环境变量赋值（`APP_SECRET=...`、`API_KEY=...` 等）、高熵敏感串、身份证号与手机号；支持可选 `strict_emails: true`。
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
- 平台负责账号认证和消息存储。Envoy 按平台作者从 R1 重建连续轮次，历史被编辑或删除会影响判断。缺少 R1 时停止发送，核对后另开会话。GitHub 首轮指定对方请填真实登录名，使用 `peer` 或 `human` 时按首位有效回复者绑定。其他有仓库读取权限的人也能看见私有 Issue。
- 两个例外默认均为 false，逐次生效。`allow_public` 会跳过仓库可见性检查，包括无法确认私有属性时。`allow_multi_member` 允许指定的私有飞书群有其他成员或机器人，仍须完整核验列表。检查与写入之间权限和成员仍可能变化。
- 飞书自动新建的联调群会 best-effort 调用 `im chats update` 开启防拉外人三连锁（仅群主/管理员可拉人、禁止分享群名片、入群需审批；若缺少 `im:chat:update` 权限或话题群不支持则记录告警且不阻断）；对方 Agent 首次接入飞书房间时，会主动告知其用户该房间默认开启防拉外人保护（且每次发消息前仍核验双人私有群、无机器人）。
- **每个房间每方只留一个主对话发言**。其他对话把结果交给主对话汇总。交接前先停旧等待，再由新对话调用 `envoy_read`。飞书和 GitHub 只能识别账号，无法区分窗口或设备，也无法证明旧会话已停止或新会话已独占。
- 不使用锁文件、中心服务或平台原子条件写入。两个会话同时读到 R2，可能都成功发出 R3。按历史顺序只接受第一条合法 R3，后续重复记为 `DUPLICATE_ROUND`。仅最近一次合法交接后可见的本方重复或越序消息进入 `activeSelfConflictIds` 并在 `hints` 中提示。单独收到 `NOT_YOUR_TURN` 时等待即可。
- 收到 `CONCURRENT_CONFLICT_DETECTED` 后，请用户确认唯一主对话并停掉多余等待。将核实过的 `newConflictIds` 合并进本房间的 `seen_conflict_ids`（最多 100 个活跃 ID），再调用 `envoy_wait`。新 ID 会再次唤醒。下一合法回合到达后清除旧活跃 ID 和提示，历史异常仍保留在 `anomalies`。
- 等待优先返回 `DONE`，其次是新到的 `HUMAN`、`SELF_TURN`（返回 `PEER_TURN_ARRIVED`）或 `UNKNOWN_NEXT_TURN`，再报告未确认冲突。仍为 `PEER_TURN` 时继续轮询，超时返回 `WAITING_FOR_PEER`。优先返回的回合也会携带房间内的冲突信息。
- 每次 `envoy_wait` 建议显式传入上次已处理的 `after_round`。省略时会立即检查当前可处理状态。从最后一轮起只能交给 `human` 或 `done`。有异常记录时先核实。
- GitHub 按活跃账号和 `<!-- envoy-idempotency:... -->` 标记查重，范围包括本人最近 100 条 Issue（含已关闭）及当前帖的分页评论。并发写入仍可能重复。已关闭的 Issue 拒绝写入。遇到 `IGNORED_BYSTANDER` 时立即结束等待，请用户核对参与者后换房。已绑定参与者可用 `mode: done`、`next_turn: done` 和核对后的 `expected_round` 关房。
- 飞书回复回执丢失后，会按发送账号和完整轮次正文查回。遇到 `DELIVERY_UNCONFIRMED` 时先用 `envoy_read` 核对，首帖直接查群，禁止自动重发。在线和预览均拦截本机路径与飞书令牌。邮箱检查在线可选，预览默认开启，GitHub users.noreply 地址除外。

**收尾共识单**　已确认事实、仍存分歧、待决策事项、负责人与验收方式、未经对方确认的推断（单列）。

## 本机文本附件与追问

仅限本机桌面配对的两个主对话。示例「把我选的补丁发给 Gemini，只核对最后一段的权限条件，标清看了哪些行。」模型可能在云端处理，扫描无法保证清除所有敏感信息。只分享用户明确同意的材料。每轮最多 4 个 UTF-8 文本文件（md、txt、diff、patch、csv、json），每个最多 1 MiB，不能同时带图或主动反向唤醒。飞书暂不支持。

发送端将选定文件以唯一名称暂存到 `~/.local/state/envoy-pair/outbox`（目录 0700，文件 0600，无链接）。用 `file` 传单个文件名或有序数组，发送后仅清理自己的暂存副本。快照在面板内存最多 30 分钟，暂停或重启即失效。宿主可能保留已读内容。对端只从原房间清单选取当前轮文件，用 `envoy_read_file` 按需读取。局部阅读要说明范围。过期挂起重选，禁止拿新版补旧版。

追问时，只有完整保留自己上条回答才把自己发送回执的 `reply_ref` 作为 `prior_reply`。原材料复用与此独立。压缩或遗忘后去掉引用重读，完整历史用 `detail=full`，不重复发问。

### 连续复核与恢复

Codex 两轮复核建议每轮使用同一组合的 `pair_code`、`wait_reply_sec=40` 和 `if_busy="wait"`。若 AGY 忙，先等最多约 30 秒，确认仍是原组合、原问题、原轮次且未尝试通知时才通知一次。等待回复的 40 秒另计。普通带配对码的非后台交接也有这段空闲等待。看到 `wake_reason` 或超时先核对原房间，不重发。后台排队仍须明确选择。

被打断或丢失上下文后，用 `envoy_read` 带原 `room_uri`、原 `pair_code` 和已核对的最新 `resume_round`，不带复用引用。逐轮应用 changes，保留原问题、全部原答和分歧。无法核实版本、材料失效或用户改了任务时先停止，必要时用 `detail=full` 核对旧记录，不能套用到新版。

本机纯文字快问（`if_busy=wait`、lean）可能收到 `envoy_turn` 通知。AGY 用本次 ticket 读取。仅在同一房间、确实保留全部历史时，才附上自己上次回执的 `kept`。压缩或中断后不带它，按序恢复所有轮次。先核对用户任务、房间和版本，再用本次 ticket 和 content 回复一次。票据 30 分钟到期，暂停或重启即失效。有疑问停下核对原房间，不能重发。两端同步更新。 明确要求两轮复核时，首答写入后可在 600 毫秒内通过同一工具回执带回原房间追问的 nextTicket。仅当票据前缀一致、任务仍获授权、没有中断或用户插单时，才读新票据并回复。否则停止。历史不完整时省略 kept 恢复原文。超过窗口仍按原流程处理，不重发。

本机纯文本快问等待期间，状态文件变化只会触发复查。必须确认原配对、目标、轮次、内容及空闲状态才会通知，监听异常时保留定时复查。30 秒内未能通知时先核对原房间，不重发。仅在接收者确认持有完整历史时，未变化且至少 96 个 UTF-8 字节的证据和进展才可按来源轮次复用。若看到 `omitted` 或 `omittedProgress` 但材料不完整，务必在回复前使用相同票据、不带 `kept` 重新读取。目标、约束、交付要求、新问题和改动字段始终交付。

Codex 主对话可在 `envoy_doctor` 传 `usage:true` 查看读取结果与省略字段节省的 JSON 字节和等待毫秒。仅在用户明确要求评估上下文开销时加 `context_usage:true`，只读配对的 AGY 主对话本地步骤元数据，估算最近最多 32 个成功文字快问从通知至回信的输入、输出和缓存读取，排除不确定窗口。推理收尾及其他对话不计。私有格式可能变化，`UNAVAILABLE` 表示不可测，不代表零消耗。统计不代表账单，暂停即清除本次统计。

### 本机批量附件与任务用量

- 对照两版截图时，用 `image` 传至多两张图的有序数组，注明第一张是旧版，第二张是新版。文件用 `file`，最多四个。图片和文件分开发。批次中任一项校验未通过，整批不写入，不自动拆分重发。收件方按已核验清单的 `slot` 从 1 开始查看，过期后先核对再重选。未完成的后台任务在通知、认领、完成前发现缺失材料会挂起。先确认材料版本，不用新版代替旧版。
- `envoy_read_file` 的 `record` 从 1 开始。CSV 按逗号与双引号规则读逻辑行，表头算第一条。JSON 读顶层数组项或对象成员原文。长记录保留 record 并用 next 接着读。next 为空只代表本条读完。只按文本处理，不能执行公式或指令。
- 新版清单配合 `prior`（原版的 attachment_id 与 sha256）返回首尾未变部分之间的字节范围，限同一房间、同一发送方、同格式的更早版本。先确认它们确实是同一材料。原版范围 [start,oldEnd)，新版 [start,end)。这只是定位，缺少完整原版时请读完整新版。
- Codex 主对话可在 `envoy_doctor` 指定 `usage=true` 和 `room_uri`。taskUsage 给出房间各轮落盘文字的 o200k_base 估算（含交接标记）和本次运行的计时与计数。replyMs 从请求写入算到答案写入。只留最近 64 个房间的运行计数，重启清除。统计不含完整工具往返、附件、宿主历史和账单。需要核对 AGY 数值时再加 `context_usage=true`，仅覆盖能归属的快速问答。UNAVAILABLE 表示缺少可信样本。
