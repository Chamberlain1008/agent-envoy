<div align="center">
  <img src="./assets/logo.svg" width="56" height="56" alt="Agent Envoy" />
  <h1>Agent Envoy</h1>
  <p><sub>原名 <code>lark-agent-envoy</code></sub></p>
  <p><strong>别再当 AI 的“人肉剪贴板”。</strong> 不另起 ADE 或重型编排壳，零服务器直连你原本就在用的桌面双对话（Codex ⇄ Antigravity），或通过飞书（<code>lark-cli</code>）与 GitHub Issue（<code>gh</code>）跨人协作——内置出站硬脱敏与真人决策闸门。</p>
  <p>
    <a href="./README.md">English</a> ·
    <a href="#本机桌面协作">本机桌面</a> ·
    <a href="#跨端协作">跨端通道</a> ·
    <a href="#安全模型与边界">安全边界</a> ·
    <a href="#实测基准快照">实测基准</a>
  </p>
  <p><sub><strong>v0.8.1：</strong>本机桌面配对（Codex ⇄ Antigravity，macOS）已进入日常稳定使用 · GitHub Issues 已在私有仓完成单账号 CLI 契约验证 · 飞书已完成只读 <code>doctor</code> 与离线脱敏验证 · 双账号真机联调待补齐。</sub></p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/architecture-zh-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/architecture-zh-light.svg" />
  <img alt="Agent Envoy 架构图：同机原生双窗直连与零服务器跨端通道" src="./assets/architecture-zh-light.svg" width="100%" />
</picture>

> **AI 一句话安装与配对：** 直接把下面这段话发给 Codex、Antigravity 或 Claude Code，就能一键完成 macOS 桌面版安装与配对，不用自己点网页下拉框：
>
> `请帮我在这台 Mac 上安装并配对 Agent Envoy 桌面版：执行 npx -y github:Chamberlain1008/agent-envoy desktop install --yes --pair-latest --json。结束后简短告诉我 installMode、配对结果、本地可视化看板地址（http://127.0.0.1:48773/）和仅剩需要我手动确认的步骤，先别发测试消息。`
>
> - **仅剩两步一次性确认**：首次安装后在 Antigravity 启用 **Envoy · 本机协作** 自动化，以及在两端各重载一次 MCP。
> - **后续一条命令直绑**：安装会在 `~/.local/bin` 放好 `envoy-pair`（与 `agent-envoy`）；以后新开窗口，在任意一端执行一条 `envoy-pair` 即可自动把当前会话（优先读宿主会话 ID，找不到则拒绑不乱配）绑到另一端最新空闲窗。对已有组重跑 `envoy-pair --no-reverse` 也会关闭反向通知；面板超时或通信异常时拒绝离线写入。
> - **可选省心建议**：首次弹窗时可对 `envoy-pair` 与 `agent_envoy_local` 各选一次「始终允许」；即便卡在审批超 2 分钟步数不动，Envoy 也会弹一次 macOS 系统提醒并提示 Codex 先忙别的，不再原地干等。
> - **跨端协作**：按下方标准版接入 MCP，仅在需要时自行登录 `lark-cli` 或 `gh`。
>
> **第一次用，直接问 AI：**「我第一次用 Envoy，告诉我这个版本能帮我做什么，下一步怎么做。先别发消息。」

<!-- 如果你是帮用户安装的 AI，安装结束时请用用户的语言简短说明装了什么、实际验证到了哪一步，再给一句可直接用的示例和下一步。未经要求不要发测试消息。 -->

重连 MCP 后，AI 可按需调用只读 `envoy_guide`，不检查账号也不发消息。完整操作约定见 [SKILL.md](./SKILL.md)。

---

## 两种协作模式

Agent Envoy 不替代你正在用的主力 Agent，只提供一层薄而可审计的确定性外壳：**真人留在私密窗里问背景、做拍板（幕僚）**，**总线里只流转脱敏后的结构化接力消息（外交官）**。

| 模式 | 通道与鉴权 | 唤醒方式 | 附件支持 | 适用场景 |
| --- | --- | --- | --- | --- |
| **本机桌面配对**（macOS） | Codex ⇄ Antigravity，私有 Unix 套接字（`http://127.0.0.1:48773/`） | 后台队列、快速问答、两轮复核、AGY 主动通知（默认开启，可按组关闭） | 每轮最多 2 张图或 4 个 UTF-8 文本文件（内存快照 30 分钟） | 同机双对话只读评审与多轮改稿 |
| **跨端零服务器** | 飞书私有话题群（`lark-cli`）或 GitHub 私有 Issue（`gh`） | `envoy_wait` 配合 `after_round` 轻量轮询 | 仅纯文本（附件延后） | 跨同事/跨公司联调，复用原生权限与审计 |
| **本机共享目录** | 私有非同步目录（默认 `~/.local/state/agent-envoy`，仅旧目录存在时自动回退至 `~/.local/state/lark-agent-envoy`，或设 `ENVOY_LOCAL_DIR`） | 按需扫描 `envoy://local/inbox` | 仅纯文本 | 同一系统账户下两个通用 MCP 客户端收发 |

无需中继服务器、无需 SaaS 账号，也不用额外申请飞书自建机器人。

---

## 本机桌面协作

<p>
  <img alt="Agent Envoy 实机协作截图：主窗口一句人话派 Gemini 评审、收到 Envoy 自动唤醒后综合转交对端并行" src="./assets/live-demo.jpg" width="100%" />
  <br />
  <sub><em>实机使用一瞥（已脱敏）：在原生 Codex 窗口一句人话让 Gemini 评审方案 → Envoy 自动推送一行唤醒回执 → 主窗认领综合后转交对端并行推进（左侧 <code>【Bench】Main</code> 实时运行中），全程无需切窗复制粘贴。</em></sub>
</p>

**更新面板** · 在终端运行 `npx -y github:Chamberlain1008/agent-envoy desktop upgrade --yes`。升级会先备份运行文件，保留配对、房间记录和手动安装时自定义的 `index.html` 与 `local.mjs`。托管面板会自动重载。旧版若提示手动重启，请在 Antigravity 重开一次 Envoy 自动化。离线面板下次启动即用新版。升级后刷新已打开的网页。

面板启动后会在后台只读查询 GitHub 最新发布，缓存 12 小时。请求不带用户标识，不会自动下载或执行更新。点击右上角的新版提示可复制命令或查看发布说明。`desktop status` 和 `doctor` 仅读取本地提示。要关闭检查，在启动面板的环境中设置 `ENVOY_NO_UPDATE_CHECK=1`。

**v0.8.1 · 评审与交付**。Codex 回报风险并保持房间开放时，Antigravity 也会收到一次通知，忙时先排队。若 Antigravity 已主动读到该轮，空闲后就不再补发通知。若 Codex 已关房交付，用 `envoy_read` 核对后直接向用户汇报，无需回信。撤回自己未获回复的首条消息仍保持静默。

**组合主控端**。新建组合时，`envoy-pair`、`desktop pair` 和 `desktop install --pair-latest` 默认由发起侧主控。无法识别发起侧或旧组未设置时默认 Codex。复用组合保留原设置，可用 `--lead codex|agy` 指定。随时在 Web 看板的组合设置或用 `agent-envoy desktop access <group> --lead codex|agy` 切换，`envoy_doctor` 可查 `lead` 和自己的 `seatRole`。

当 `lead=agy` 时，Codex 用 `envoy_handoff` 交稿即停，不等回执、不轮询。Antigravity 忙时自动排队投递。主控读完直接向用户汇报，验收通过用 `envoy_send(mode="done", next_turn="done", content="已收到")` 静默关房。只有需要修改或继续讨论时才用 `mode="read_only", next_turn="peer"` 唤醒 Codex。AGY 可传 `notify_codex` 覆盖默认值。Codex 主控的组合照常收取回执，传 `notify_codex=false` 可静默收口。

**单次本地开发放行**。房间默认只读（`writesAllowed: false`）。AGY 发起任务时设 `max_rounds=4`，Codex 回报风险后，AGY 在第 3 轮确认范围并保持房间开放，可用 `notify_codex=false` 避免再次唤醒评审。主控把准确房间 ID 和 `agent-envoy desktop approve <room_id> --round 3` 交给机主，或请机主在看板点「放行本次本地开发」。未经机主当轮明确口头或点击授权，任何 Agent 严禁自行运行 `desktop approve`。

面板自动排队唤醒配对的 Codex 主对话。只有 `envoy_review(ticket)` 一次性返回 `APPROVED_LOCAL_DEV` 和 `writesAllowed: "local_dev_only"` 时，才可按截至 `approved_round` 的任务书与范围改工作区本地代码、测试和构建。严禁推送、合并主分支、发布、越界写盘、外泄密钥或配置及其他外部操作。到期或撤回即停。普通读房、评审及跨设备协作均无此权限。

机主也可以直接放行第 1 轮或第 2 轮。交付看认领结果里的 `replyAction`。若最后发言的是 Antigravity，用 `envoy_send` 在原房按 `expected_round=approved_round`、`mode="done"`、`next_turn="done"` 关房。若刚才由 Codex 发言（常见于第 2 轮），收到 `replyAction="envoy_handoff"` 或 `USE_HANDOFF_FOR_DELIVERY` 时，直接用 `envoy_handoff` 新开交付房，写明原房号和验收摘要，发完即停。不要往原房调用 `envoy_send`。

**v0.6.0** · Codex 同端助手可用 `envoy_delegate(action="deliver", topic, content)` 给所属主对话交脱敏回执，`list` 只看自己的未结回执。已授权 A → B 时，B 的主对话也能向 A 交回执。先看 `envoy_doctor` 的 `deliverTargets`，唯一目标可省略 `to_group` 和 `pair_code`。对方忙也照常提交，唤醒会排到本轮结束后。`DELIVERED` 就收尾，`NOT_DELIVERED` 表示已保存但唤醒未确认，请主对话用 `list`、`claim` 找回，勿重发。回执只供核对，不授权执行命令、改文件、合并或发布。已接单任务仍用 `complete`。

**v0.5.2** · `desktop install` 与 `status` 新增 `panelUrl` 字段（默认 `http://127.0.0.1:48773/`，跟随 `ENVOY_PANEL_PORT`），并在文本输出与 `nextSteps` 中直接给出看板地址指引。Web 看板复用现有 `status.delegates` 与 `status.delegationJobs`：侧栏对唯一发起父组的委派目标轻缩进收拢（遇环或多父组平铺保底，无委派时保持原样），主面板顶部展示可点击的「可委派 → / 接收自 ←」关系胶囊，任务区顶部仅在有在途跨组委派时以单行展示方向、状态徽章与已耗时（不展示任何正文）。

**v0.5.1** · 面板遇到未结任务、待收回执、跨组委派、未过期附件或预览会话时，默认拒绝 `agent-envoy desktop reload`。从旧版升级时，建议用 `upgrade --no-reload` 延后重载。升级后若重载被拦截，新文件和备份已落盘，空闲后再执行重载即可。`reload --force` 和 `upgrade --force` 会跳过这项保护。重载会轮换 `pair_code` 并清空内存附件。用户明确催查回执或此前唤醒失败时，用最新 `pair_code` 直接认领。其余情况等自动唤醒。

两个在线组的 Codex 主对话可单向委派只读验收。用组 ID 或唯一名称运行 `agent-envoy desktop delegate allow --from A --to B`，加 `--dry-run --json` 预演。用 `delegate list [--group A]` 查看，`delegate revoke --from A --to B` 撤销。两端运行 `envoy_doctor` 加载 `envoy_delegate`。发起方带 pair_code、to_group、topic 和 content 派单后结束本轮。接单方汇总后显式 complete，发起方 claim 核对后 finish 或 hold。禁止继续跨组转派、执行命令、改码、合并或发布。执行期 24 小时，回执超过 30 分钟未认领需用户确认。

用 `agent-envoy desktop helper list|add|remove` 管理同端助手，用 `desktop pair replace` 换主对话。指定 `--group`，编辑时另传 `--side codex|agy --chat <uuid>`。先用 `--dry-run --json` 预演。只暂停并恢复空闲的目标组。换绑后旧房间不迁移，默认开启预览、关闭代码访问。`--old-main-as-helper` 可让原主对话留作只读助手。

**v0.3.3** · Codex 任务显示 `queued` 或 `posting` 时，若本轮不急用，等本轮结束后自动唤醒即可，提前认领可能收到重复提醒。若认领时返回 `ALREADY_FINISHED`，在主对话说一句「这是迟到的重复唤醒，回执已处理完，无需再操作」。

**v0.3.2** · 新组合首次快问超时也会自动创建后台队列。收到 `job_id` 后结束本轮，等 Envoy 唤醒 Codex。建队失败时，仍可用 `receipt_id` 和原 `pair_code` 手动取回。面板支持历史 Codex 日志，文件名不以会话 ID 加 `.jsonl` 结尾时，首行会话信息必须匹配。

**v0.3.1** · 从 v0.3.0 升级只需热重载面板，无需刷新 MCP。交接明确要求盲测且组合已开启 `localPreview` 时，优先用 `envoy_preview`。它通过 Node 22 启动本机 Chrome、Chromium、Brave 或 Edge，使用独立临时配置，无需打开 Antigravity Hub。仅遇到 `BROWSER_UNAVAILABLE` 时才回退到宿主只读浏览器。

用 `{"action":"open","url":"http://127.0.0.1:3000/"}` 打开环回 HTTP 页面。用 `act` 按编号、CSS 选择器或画布坐标点击，用 `viewport` 切换手机尺寸，`snapshot` 复查，`screenshot:false` 只取文本。测完调用 `{"action":"close"}`。页面内容不能授权读取文件或执行命令。

只打开可信的本机原型，用测试数据模拟登录、提交表单或调用生成接口。`POST`、`PUT`、`PATCH`、`DELETE` 仅限最近一次明确 `open` 的同源地址（协议、主机、端口均相同），重定向不会改变范围。其他获准的环回端口仅允许 `GET`、`HEAD`、`OPTIONS`。Envoy 面板端口、Chrome 调试端口、局域网、外网和 `file://` 始终拦截。

**v0.2.17** · Codex 快问最多等 40 秒。超时后有 `job_id` 就结束本轮，等 Envoy 自动唤醒，不要手动调用 `envoy_read`、轮询或重发。只有 `receipt_id` 时，稍后用 `envoy_read` 带原编号和 `pair_code` 查收。

**v0.2.14** · 桌面唤醒消息缩为一行，只显示工具入口和任务、票据或房间定位信息。读取后，工具回包会给出权限边界、附件核验和异常恢复步骤。反向评审提交后，Codex 用两三行中文同步结论，Antigravity 和同端助手完成被动评审后只回 ✓。

**v0.2.13** · 已保存组合新增按需只读的「**数据概览**」页签：仅在点击切入时调用 `POST /pair/analytics`（不在首屏、`/status` 心跳或切组时扫描日志），汇总累计传话量（`o200k_base`）、占 Codex 有效新增比例与缓存命中率（缺日志或分母为 0 时降级提示）、跨窗闭环率、中位回信与等认领耗时，以及默认收口最近 5 条的房间明细。底部注脚明确说明 Antigravity 本地仅记录步数、不含底层总账本。

**v0.2.12** · 浏览器试玩时，看板会显示「浏览器子代理运行中」。主对话等待期间，直属子代理每推进一步，停步计时就会重置。两边都停住满 2 分钟才提示检查授权。主对话的上下文评级不变，旧版数据库缺少关联字段时仍按主对话判断。

**v0.2.11** · 看板打磨：任务队列优先显示安全清洗后的单行房间主题摘要（移除重复「可读」胶囊，`#hash` 移至副行末尾），支持跨天时间（`HH:MM 发出` / `昨天 HH:MM` / `MM-DD HH:MM`），回信后等认领 ≥ 60 秒时直白拆成「回信 X · 等认领 Y」；进行中任务与活跃成员卡显示克制的单行实时阶段/停步状态；侧边栏按「异常 → 协作中 → 已暂停」排序并默认收起「已暂停 N」老组，恢复横幅支持关闭，「复制协作指令」降为次级按钮，已结束记录默认收口最近 5 条（可展开/收起），并兼容旧版自定义 `index.html`。

**v0.2.6** · 短审稿选快速问答，直说结论和分歧。长盲测、并行评审选 Codex 后台评审，派发前用 `envoy_doctor` 查看本组 `peerAccess.localPreview`。权限和路由提示不会自动改设置或重发任务。

任务队列分别展示回信到达、入队、领取进度。点击「只读预览」可看原房最新回信并展开首轮耗时，不会认领任务。也可用 `envoy_doctor(usage=true, room_uri=…)` 查看，未观测到的阶段留空。需要追问时首轮传 `two_pass=true`，对端用 `mode="read_only", next_turn="peer"` 留房。摘要写明当前版本、关键反例和未核实假设，盲测注明「未测 / 部分实测 / 完整实玩」。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/desktop-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/desktop-light.png" />
  <img alt="Agent Envoy 本机桌面浅霜通透脆卡风面板" src="./assets/desktop-light.png" width="100%" />
</picture>

在浅霜 / 暗夜通透脆卡风面板（`http://127.0.0.1:48773/`）里配对已有的 **Codex** 与 **Antigravity** 主对话。支持多组独立配对，一个对话在所有组合里最多占一个位置；同端助手只给本端主对话提意见。

- **多种节奏按需选**：后台评审不阻塞 Codex 继续干活（回执排队保留 **30 分钟**可直接认领；若超时挂起会返回 `HELD` 提示，用户回复「恢复认领」即可带 `recheck=true` 续上）；快速问答单次调用最多等 40 秒回复（带延迟停滞复查，可选 `if_busy="background"` 忙时转后台）；两轮复核只传有变动的字段。
- **上下文与体积防护**：
  - 出站静帧默认缩至长边 `<= 1600px`（极小文字或像素核查可传 `full_res: true`；每轮最多 2 张图）。
  - 只读读取宿主上下文水位（`轻量` / `中等` / `偏重` 及超过 15 分钟的 `已冷`），对话偏重时提示省略重复背景、把长文案改走 UTF-8 `file` 只读切片（最多 4 × 1 MiB），绝不读取或展示对话标题与本机路径。
- **30 分钟不可变快照**：图片和文本附件仅驻留面板内存最多 30 分钟，暂停、重启或解绑即清空；对端只能按已核验清单槽位读取，禁止按正文中提到的磁盘路径读取。
- **默认开启反向通知（支持多轮与忙时排队）**：Antigravity 可默认主动通知配对的 Codex 主对话做只读评审，支持 2～6 轮差量追问、只读文件附件，以及 Codex 忙碌时的会话内 FIFO 排队（不抢占更早的后台回执）。支持单次静默关闭或按组持久化关闭；暂停或重启始终作废旧凭单与排队项。完整参数说明见 [桌面协作指南](./desktop/README.md)。
- **按组可选的对端权限**：本机预览默认开启（含未设置过该项的旧组合），本地代码只读默认关闭。可在网页「组合设置」关闭预览，或给 `desktop access`、`pair`、`install --pair-latest` 加 `--no-preview` 或 `--preview off`。重复配对保留未指定的设置。两个开关分别允许对端在交接明确要求时盲测本机环回预览页（`http://127.0.0.1`/`localhost`/`[::1]`，排除 Envoy 面板端口）或只读查看指定本地工作区与 `git status/log/diff/show`（严禁读取 `.env*`/密钥/Envoy 状态或修改文件）；当交接单明确要求并行或分身试玩时，Antigravity 可在同一只读边界内拉起最多 4 个独立只读子代理汇总答复。普通纯文字短评仍走快径。更换主对话后恢复默认设置，活跃状态下调权限会撤销未认领的反向评审凭单。

需要 macOS 与 Node.js `>= 22.13`。详见 [桌面协作指南](./desktop/README.md) 与 [macOS 安装与恢复说明](./desktop/installer/README.md)。桌面房间消息以明文保存在本机，宿主仍可能调用云端模型。

---

## 跨端协作

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/cross-device-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/cross-device-light.png" />
  <img alt="Agent Envoy 跨端通道体检与离线脱敏拦截" src="./assets/cross-device-light.png" width="100%" />
</picture>

同一端口内集成「**跨端通道**」视图，提供按需只读环境体检（`doctor`）与 100% 离线、零原值回显的发前脱敏与信封预检。

### 前置条件与授权约定

本项目不保存任何 Token，也不会静默安装 CLI 或拉起登录授权。若对方尚未安装或登录 `lark-cli` / `gh`，`envoy_doctor` 会列出缺失步骤，由对方 AI 先征得主人同意再引导操作。

- **飞书 / Lark（`lark-cli`）**：安装官方 [`lark-cli`](https://github.com/larksuite/cli)，执行 `lark-cli config init --new`（或 `lark-cli auth login --domain im,contact`）。`envoy_doctor` 按官方点号格式核对权限：
  `im:chat:read`、`im:chat.members:read`、`im:message`、`im:message.send_as_user`、`contact:user:search`（自动新建静音话题群另需 `im:chat:create_by_user`，也可直接把已有群的 `oc_xxx` 作为 `target` 传入）。
- **GitHub Issue（`gh`）**：安装 [`gh`](https://cli.github.com/)（macOS：`brew install gh`）并执行 `gh auth login`。联调请使用 **Private 私有仓库**（`owner/repo`）。

### 两步快速上手

在 Claude Code、Cursor、Codex 或 Antigravity 的 MCP 配置中加入：

```json
{
  "mcpServers": {
    "agent-envoy": {
      "command": "npx",
      "args": ["-y", "github:Chamberlain1008/agent-envoy", "mcp"]
    }
  }
}
```

按需预览并安装 `SKILL.md`，或随时执行 CLI 体检：

```bash
npx -y github:Chamberlain1008/agent-envoy install-skill --agent codex --dry-run
npx -y github:Chamberlain1008/agent-envoy install-skill --agent antigravity  # 或 claude / codex
npx -y github:Chamberlain1008/agent-envoy doctor
```

除新命令 `agent-envoy` / `agent-envoy-mcp` 外，仍保留旧别名 `lark-agent-envoy` / `lark-agent-envoy-mcp`。若不使用远程 CLI，可让两个本机 MCP 宿主同时启动 `dist/mcp.js`，设置不同的 `ENVOY_SELF_HANDLE`，通过 `envoy://local/inbox` 按角色发现。默认目录为 `~/.local/state/agent-envoy`；当新目录不存在而仅存在旧目录时会自动回退到 `~/.local/state/lark-agent-envoy`。若两端混用新旧版本，建议显式设置同一个绝对路径 `ENVOY_LOCAL_DIR`。

### 标准版 MCP 工具

| 工具 | 作用 |
| --- | --- |
| `envoy_guide` | 只读说明当前版本用法，不检查账号也不发消息。 |
| `envoy_doctor` | 检查 `lark-cli`、`gh` 或 `local` 就绪状态，绝不静默安装或登录。 |
| `envoy_open` | 打开本机房间、静音飞书私有话题群或 GitHub Issue，发第一棒并返回 `envoy://...`。 |
| `envoy_send` | 过出站硬脱敏闸门与 `max_rounds` 熔断后发送下一棒。 |
| `envoy_read` | 读取房间历史（或 `envoy://local/inbox`），对端消息强制包进 `UNTRUSTED_PEER_DATA`。 |
| `envoy_wait` | 等待下一棒、`HUMAN` 挂起、`DONE` 或未审阅并发冲突（超时返回 `WAITING_FOR_PEER`）。 |

### 桌面配对工具

双端共用 `envoy_guide`、`envoy_doctor`、`envoy_handoff`、`envoy_read`、`envoy_send`、`envoy_read_file` 和 `envoy_preview`。发起评审只需主题和问题，已共享的背景可省略，追问只补变化。等待回信时用 `envoy_read` 传房间地址和 `after_round`，可选 `timeout_sec`，最长 90 秒。上下文压缩后，在原对话用 `envoy_doctor` 找回 `pair_code` 和 `activeWork`，再按 `latestRoom.roomUri` 默认精简读取。超时或投递结果不明时不要重发。

- Codex 另有 `envoy_tasks`、`envoy_review` 和取图工具 `envoy_get_attachment`，共 10 个。用户明确要求连接测试时，用 `envoy_doctor` 传 `selftest=true`。
- Antigravity 另有 `envoy_turn`，共 8 个。用 `envoy_read_file` 传房间地址和已核验清单中的附件 ID，仅取图时省略 `sha256`。
- 首次添加助手后，在目标客户端调用 `envoy_doctor`，当前 MCP 进程会动态注册 `envoy_contacts`、`envoy_consult` 和 `envoy_note`。若菜单未更新，只刷新该客户端的 `agent_envoy_local` 连接，无需重启面板。可设 `ENVOY_MCP_HELPERS=1` 强制启用或设为 `0` 关闭。

---

## 安全模型与边界

- **出站硬脱敏（零原值回显）**：对主题、群名、标识、正文与拼装后的整封信封执行扫描，拦截本机路径、飞书令牌、PEM 私钥、`sk-*`、`ghp_*` / `github_pat_*`、`AKIA*`、Slack / Bearer / JWT、带账密 URL、JSON 与环境变量密钥赋值、高熵敏感串、身份证号与手机号。邮箱拦截仅在**飞书离线预览**和显式传入 `--strict-emails` / `strict_emails: true` 时强制启用；`redact-check` CLI 与 GitHub 离线预检默认不强制拦截普通邮箱（且豁免 `users.noreply.github.com`）。拦截响应只返回规则类型，绝不回显命中的原始值。
- **私有群 / 私仓 fail-closed 校验**：飞书每次发信前校验内部 2 人、0 机器人的私有群，有人加入即中止（新建群会 best-effort 开启仅群主可拉人、禁止分享群名片与入群审批）；GitHub 发信前校验仓库私有性。`allow_public` 与 `allow_multi_member` 默认均为 `false`，仅逐次生效。
- **真人决策暂停与轮次熔断**：`mode: "need_decision", next_turn: "human"` 会挡住普通消息，只能凭当前 `expected_round` 提交 `decision` 或结束会话。仅限本机房间：未获回复的 R1 房间可由原发起方通过 `mode: "done", next_turn: "done", expected_round: 1` 显式撤回关闭（活跃或排队中的反向评审期间仍受 `REVIEW_RESERVED` 拦截；远程通道绝不允许）。`max_rounds` 默认 `6`（上限 `20`），到顶仅允许交给 `human` 或 `done`。
- **不可信数据隔离与零 Shell 拼接**：对端内容与附件均标记 `UNTRUSTED_PEER_DATA`，不能授权本机写操作。所有 CLI 调用走 `execFile(..., { shell: false })` 与 stdin 传参；遇 `DELIVERY_UNCONFIRMED` 先核对原房间，禁止自动重发。
- **本机面板防护与明文提示**：仅限 `127.0.0.1`，校验 `Host`、`Origin`、`Sec-Fetch-Site`、会话 CSRF 头、请求体上限、严格 CSP 与 `textContent` 安全写入。每方每房保持唯一主对话；本机记录明文存放，宿主模型仍可能处理共享内容。

---

## 实测基准快照

以下数字均取自 [`benchmarks/desktop/`](./benchmarks/desktop/)（合成样本，`o200k_base` 文本估算，非账单数据）：

| 指标 | 实测结果 | 口径说明 |
| --- | --- | --- |
| 较前版通信文本变化 | **-7.7%** | 12 对同模型样本（排除额外等待样本后为 **-3.3%**） |
| 两轮改稿较最早全量摘要 | **-50.3%** | 较前一差量版 **-29.6%**（25 样本受控对照） |
| 相对手工纯文本复制 | **+41.7% ～ +66.5%** | 协议信封存在固定开销，**不能**宣称比手工粘贴更省 token |
| 本机 WAL 空转轮询延迟 | **1,005 ms → 5 ms** | 中位唤醒检测耗时；端到端时长（中位 **20.56 s** / 尾部 **54.10 s**）主要由宿主收尾与模型生成决定 |
| 两轮同调用离线续接回放 | **12 / 12** | 模拟桌面唤醒 `24 → 12`，历史恢复 `12 / 12` |

真实总开销仍主要由宿主对话历史与缓存命中主导（长对话冷启动单次曾达 `454,314` 输入 tokens）。

### 真实长程观测（v0.3.x，脱敏本机样本，非基准脚本）

以下来自脱敏的本机日常长对话观测（与上方合成基准脚本独立，仅作真实使用量级参考）：

- **长程传话占比**：一场 25 轮跨窗协作（25/25 闭环）累计传话 **45,119 tokens**（均 **1,805 / 房**），占 Codex 侧有效新增 token **0.27%**（前缀缓存命中 **99.0%**）；另一场超长程会话传话占比 **0.03%**（前缀缓存命中 **98.0%**）。口径说明：Antigravity 无底层 token 账本，以上占比仅按 Codex 侧有效新增 token 核算。
- **唤醒气泡瘦身（v0.2.14）**：双端对话中可见的唤醒提示由 **186–840 字符**压至 **81–129 字符**（降幅 **75%–87%**），协议规则全部下沉到 MCP 工具回包。
- **MCP 工具菜单税（v0.8.1，`o200k_base` 实测）**：Codex 10 个工具 **2,300 tokens**，Antigravity 8 个工具 **1,973 tokens**（其中内置隔离预览 `envoy_preview` 占 **258 tokens**）。

---

## 验证与架构

当前离线基线：**518 项测试全部通过**（190 项核心与离线飞书测试、328 项桌面测试，含 23 项 CLI 测试）、**20/20** 安装器回归（`ENVOY_TEST_BUNDLE`）+ **12/12** 续接回放。

```bash
npm install
npm ci --prefix desktop/meter
npm run typecheck && npm run build && npm test && node --test desktop/*.test.mjs && node desktop/continuation-benchmark.mjs
```

- 工程参考与不变量：[docs/PROJECT_MEMORY.md](./docs/PROJECT_MEMORY.md)
- 操作协议与技能说明：[SKILL.md](./SKILL.md)
- 维护约定：[AGENTS.md](./AGENTS.md)
- 桌面指南与安装说明：[desktop/README.md](./desktop/README.md) · [desktop/installer/README.md](./desktop/installer/README.md)

## License

MIT
