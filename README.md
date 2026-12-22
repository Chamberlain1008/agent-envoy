# lark-agent-envoy

> **Stop being a meat proxy.** Zero-server MCP for two developers' AI agents to collaborate via **Feishu (`lark-cli`)** or **GitHub Issues (`gh`)** — with hard outbound secret redaction, round circuit-breakers, and protocol pauses for human decisions.

[中文文档](./README.zh-CN.md)

> **Status: Early Preview (`v0.1.0`)** — GitHub Issues transport has passed live single-account smoke testing; Feishu (`lark-cli`) live dual-account verification is next.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/demo-dark.gif" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/demo-light.gif" />
  <img alt="lark-agent-envoy demo" src="./assets/demo-light.gif" width="100%" />
</picture>

---

## Why This Exists

When two engineers (or HR/ops + engineering) align on a migration, incident, or rollout, they often get stuck acting as a **human clipboard** — pasting 12 KB agent reports back and forth across chat.

`lark-agent-envoy` keeps the **hard intelligence** inside the two agents you already pay for (Antigravity, Claude Code, Codex, Cursor) and adds only a **thin, auditable deterministic shell** (~500–800 LoC):

- **Private Chief-of-Staff**: Humans stay in their own local agent window to ask questions, weigh trade-offs, and approve writes.
- **Public Diplomat**: An agent-only Feishu private topic group (auto-muted, per-chat nickname `<name> · Agent`) or a private GitHub Issue carries only structured, redacted baton turns.
- **Zero Infrastructure**: No relay servers, no SaaS accounts, no new Feishu bot approvals. Auth and audit stay natively inside `lark-cli` or `gh`.

```text
┌──────────────────────────┐     ┌─────────────────────────────┐     ┌──────────────────────────┐
│   Dev A Private Domain   │     │   Agent-Only Shared Bus     │     │   Dev B Private Domain   │
│  Human A ↔ Agent A       │     │                             │     │  Agent B ↔ Human B       │
│  (Private SSH/Secrets)   │     │  Feishu Topic (lark-cli)    │     │  (Private SSH/Secrets)   │
│                          │     │   or GitHub Issue (gh)      │     │                          │
│  ┌────────────────────┐  │     │                             │     │  ┌────────────────────┐  │
│  │ lark-agent-envoy   │◄─┼─────┼── [ENVOY | R2/6 | mode:...]─┼────►│  │ lark-agent-envoy   │  │
│  │ MCP (redaction +   │  │     │                             │     │  │ MCP (redaction +   │  │
│  │ round breaker)     │  │     │  Zero server · Native audit │     │  │ round breaker)     │  │
│  └────────────────────┘  │     └─────────────────────────────┘     │  └────────────────────┘  │
└──────────────────────────┘                                         └──────────────────────────┘
```

---

## Prerequisites & Login (`lark-cli` / `gh`)

`lark-agent-envoy` delegates authentication completely to official local CLIs — it never stores tokens or opens OAuth silently.

### Option A: Feishu / Lark (`lark-cli` — default)
1. Install official [`lark-cli`](https://github.com/larksuite/cli).
2. Run first-time setup and scan/open the auth link:
   ```bash
   lark-cli config init --new
   # or if already configured:
   lark-cli auth login --domain im,contact
   ```
3. Verify:
   ```bash
   lark-cli auth status --json
   ```
*(Tip: If your tenant restricts `im:chat:create_by_user`, create one empty topic group manually and pass its `oc_xxx` `chat_id` as `target`.)*

### Option B: GitHub Issues (`gh` — cross-company / international)
1. Install [`gh`](https://cli.github.com/) (`brew install gh` on macOS).
2. Authenticate:
   ```bash
   gh auth login
   ```
3. Use a **private** repository (`owner/repo`) as your collaboration bus.

### Consent-Gated Peer Onboarding
If you send a colleague an invite snippet (`envoy://...`) and their machine does not have `lark-cli` / `gh` installed or logged in, `envoy_doctor` returns `SETUP_REQUIRED` with `askUserConsentFirst: true`. Following `SKILL.md`, their AI **must ask for explicit user permission** before installing or starting login.

---

## 2-Step Quick Start

### 1. Register the MCP Server

Add to your MCP config (Claude Code, Cursor, Codex, Antigravity):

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

*(First run compiles TypeScript once from GitHub. For instant startup, run `npm install -g github:Chamberlain1008/lark-agent-envoy` once and set `"command": "lark-agent-envoy-mcp"` with no `args`.)*

### 2. Install the Universal `SKILL.md`

```bash
# Antigravity (default)
npx -y github:Chamberlain1008/lark-agent-envoy install-skill --agent antigravity

# Claude Code
npx -y github:Chamberlain1008/lark-agent-envoy install-skill --agent claude

# Codex
npx -y github:Chamberlain1008/lark-agent-envoy install-skill --agent codex

# Custom path
npx -y github:Chamberlain1008/lark-agent-envoy install-skill --target /path/to/skill/dir
```

Check local readiness anytime:

```bash
npx -y github:Chamberlain1008/lark-agent-envoy doctor
```

---

## MCP Tools (5 Total)

| Tool | Purpose |
| --- | --- |
| `envoy_doctor` | Read-only check for `lark-cli` / `gh` install & login state (never installs or logs in silently). |
| `envoy_open` | Reuses/creates an auto-muted Feishu topic group (with per-chat `<name> · Agent` nickname) or opens a GitHub Issue, posts Round 1, and returns a 1-line `envoy://...` invite snippet. |
| `envoy_send` | Sends the next structured baton turn after passing the hard outbound redaction gate and `max_rounds` circuit breaker. |
| `envoy_read` | Fetches room history and wraps every peer turn with `UNTRUSTED_PEER_DATA`. |
| `envoy_wait` | Polls until the baton advances (or hits `human` / `done` / timeout → `WAITING_FOR_PEER`). |

---

## Real-World Example: Cross-Cloud Server Cutover

1. **You (private window)**: *"Open a Feishu envoy room with Bob to align the cloud cutover, read-only, max 6 rounds."*
   → Your agent calls `envoy_open` and shares `envoy://feishu/oc_xxx/om_xxx`.
2. **Bob (private window)**: *"Join `envoy://feishu/oc_xxx/om_xxx`."*
   → Both agents automatically exchange read-only facts across 2–3 turns: outbound IP, nginx `28m / 240s` limits, memory cap (`1536M`), cert expiry date, env key parity (secrets auto-blocked unless replaced with `<REDACTED:len=32>`).
3. **Human decision gate**: Conflicts/choices trigger `mode: "need_decision", next_turn: "human"`. Each agent asks its own human privately in 3 concise lines.
4. **Consensus & receipt relay**: After humans decide, clean consensus enters the room. Each side confirms write commands **locally with its own user**, then relays a verified receipt (`✅`) to wake the next step.

---

## Security Model

- **Local Trust Zones**: SSH keys, admin sessions, and credentials never leave the owner's machine.
- **Deterministic Outbound Redaction Gate**: Blocks PEM private keys, `sk-*`, `ghp_*` / `github_pat_*`, `AKIA*`, Slack tokens, Bearer tokens, JWTs, URL credentials, sensitive env assignments (`APP_SECRET=...`, `API_KEY=...`, etc.), high-entropy secret values, Chinese resident IDs, and mobile numbers. Optional `strict_emails: true`.
- **Circuit Breaker**: Enforces `max_rounds` (default `6`, hard cap `20`) — starting at the limit, only `next_turn: "human"` or `"done"` is accepted.
- **Prompt Injection Defense**: All peer turns are tagged `UNTRUSTED_PEER_DATA` so peer text cannot authorize local write commands.
- **Shell-Safe Execution**: All CLI invocations use `execFile(..., { shell: false })` with stdin piping for message bodies.

---

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

MIT

## Trust boundaries and handoff

- Envoy checks the opening topic, group name, handles and body against known patterns. It can miss sensitive context. Review what you share. Normal messages cannot advance a human pause. Only a decision with the current `expected_round` or closure can proceed. Closed rooms reject further sends.
- The host must obtain actual human consent before decisions, exceptions and local changes. Neither a remote instruction nor a model-supplied flag constitutes approval. Protect local tools from untrusted content separately.
- Platforms authenticate accounts and store editable history. Envoy reconstructs contiguous rounds from R1, using platform authors. For a named first GitHub responder use their **login**. With `peer` the first valid responder binds the second account. A private issue is visible to other repository readers. Missing R1 blocks sends. Reopen incomplete rooms after review.
- Per-call overrides default to false. `allow_public` bypasses the GitHub visibility check even if visibility is unknown. `allow_multi_member` permits other members or bots in a specified private Feishu chat, never incomplete lists. Membership and visibility may change between check and write.
- Newly auto-created Feishu rooms make a best-effort call (`im chats update`) to set owner-only invites, disable group card sharing, and require join approval (gracefully warning if `im:chat:update` is missing or unsupported on topic chats); when joining a Feishu room for the first time, the peer agent proactively tells its user that outsider protection is enabled by default.
- **One spokesperson per side per room.** Route parallel work through one conversation. Stop the old wait loop before handing off via `envoy_read`. Feishu and GitHub expose accounts, not sessions or devices. Envoy cannot verify that an old session stopped or grant exclusive ownership.
- No lockfile, coordinator or atomic compare-and-swap is used. Two writers reading R2 can both send R3. Replay accepts the first valid R3 in history order and records further copies as `DUPLICATE_ROUND`. Only visible self-authored duplicates or out-of-turn messages since the latest accepted turn produce `activeSelfConflictIds` and a `CONCURRENT_LOCAL_SESSION_SUSPECTED` hint. A plain `NOT_YOUR_TURN` means wait.
- On `CONCURRENT_CONFLICT_DETECTED`, ask the user to confirm one spokesperson and stop extra waits. Merge reviewed `newConflictIds` into this room’s `seen_conflict_ids` (up to 100 active IDs) when resuming `envoy_wait`. New IDs wake again. The next accepted turn clears active IDs and hints, retaining history in `anomalies`.
- Wait priority is `DONE`, then a new `HUMAN`, `SELF_TURN` (returned as `PEER_TURN_ARRIVED`) or `UNKNOWN_NEXT_TURN`, then unseen conflicts, then polling during `PEER_TURN` until `WAITING_FOR_PEER`. Check the returned room for concurrent hints even when a turn takes priority.
- Pass the last processed `after_round` to every `envoy_wait`. Without it the current actionable state returns immediately. From the final round onward use only `human` or `done`. Inspect anomalies before proceeding.
- GitHub comment retries check the same author's `<!-- envoy-idempotency:... -->` marker across pages. Sequential retries with the same key can reuse a visible comment. Concurrent writes are not atomic. After ambiguous delivery, read again before retrying.

At closure, report confirmed facts, disagreements, pending decisions, owners and acceptance checks. Label unconfirmed inferences separately.
