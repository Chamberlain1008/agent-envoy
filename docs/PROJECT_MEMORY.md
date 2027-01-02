# Agent Envoy · Engineering Reference

> Concise engineering context and non-negotiable invariants for contributors and coding agents.

## Scope
- **Product**: **Agent Envoy** (package `agent-envoy@0.8.1`, formerly `lark-agent-envoy`).
- **Versioning invariant**: Every Envoy update MUST bump the version synchronously across `package.json`, `package-lock.json`, and `src/server.ts` (`PACKAGE_VERSION`, reused by `desktop/mcp.mjs`, `Desk.status().appVersion`, and `desktop/installer/build.mjs`), and keep the version badge visible in a corner of the Web visual panel (`#app-version`).
- **Thesis**: Zero-server MCP protocol enabling AI agents to collaborate across local desktop apps (Codex and Antigravity) and across people via Feishu (`lark-cli`) or GitHub Issues (`gh`), with deterministic outbound redaction, immutable attachment snapshots, and human decision gates.

## Current Engineering Baseline (2027-01-02)

### v0.8.1

- Successful Antigravity room reads and waits retire queued delivery notifications through the observed round. Receipts and follow-up notices stay active.

### v0.8.0
- Use the verified last author at the approved round. After AGY, Codex closes with envoy_send. After Codex, report via a new envoy_handoff room with the source ID and verification summary. Preserve strict alternation and route mistaken same-author sends to USE_HANDOFF_FOR_DELIVERY.
- Open reverse replies and closing deliveries notify AGY once. Busy deliveries finish on notification without a Codex return. An explicit rework notice starts fresh, with a new age and no inherited checkpoint. A matching development claim retires that notice.
- Public approval IDs are for display and revocation only. Only CLI issuance and the private Codex wake expose the ticket. Drop scope at claim or on advance. Stale grants can be replaced and do not block reload. Retain at most 1024 terminal markers.

### v0.7.2
- Codex closing replies via envoy_send or envoy_review notify Antigravity once for read-only acceptance under either lead. Busy peers receive a delivery job that finishes on notification. Never issue a reply ticket or queue a Codex return. Withdrawing an unanswered opener stays silent.

### v0.7.1
- New CLI pairs infer the initiating lead. Preserve saved leads, default missing ones to Codex, and switch live via peer_access without rotating the pair code.
- With lead=agy, Codex submissions never wait or promote to return jobs. Durable delivery ends at AGY notification. Acceptance closes silently. Only an explicit notification or a follow-up creates a Codex notice. Preserve existing review reservations, single-use approvals and receipt leases.

### v0.7.0
- Owner-only desktop approve and same-origin panel confirmation queue a content-free notice. Keep grants exclusively in panel memory, bound to group key, Codex Main, local room and exact round. Recheck identity and history before consuming once via envoy_review. Never grant via read or remote transports.
- Current pending grants block normal reload. Expiry, revocation, pause, replacement and completion erase scope. Local edits and tests only. No push, merge, release, secrets or external actions. The host remains responsible for enforcing its shell sandbox.

### v0.6.0
- Codex helpers deliver to their own Main and list only their open receipts. Same-group jobs bind both keys, Main and helper ID. Eight outstanding per helper. Expire and clear at 30 minutes per review stage or on revocation. No schema change.
- Main can omit the target for a single inbound route. Use doctor deliverTargets to disambiguate. A supplied pair code must match. Queue only a locator, recover unconfirmed wakes via list and claim.

### v0.5.3
- With A → B allowed, B’s active Codex Main may deliver a standalone untrusted receipt to A with its current pair code. No dispatch required, no reverse delegation or write authority. Use complete for accepted tasks.
- Keep A as fromGroupId and B as toGroupId. Insert reply_queued with task holding only topic and kind=receipt. Cap at eight outstanding standalone receipts per edge, including claimed and held. Reuse claim wakes, list recovery, checkpoint gates, leases, reload protection and invalidation. Clear task, reply, missing and lease on terminal transitions. No schema migration or additional tool.

### v0.5.2
- Desktop CLI `install` (managed and manual paths) and `status` (online, reload-required, no-admin, and offline paths) now expose `panelUrl` (derived via `panelPort()`, mapping `0` to `48773`) in JSON, human output (`Panel URL: ...`), and `nextSteps`. Both README one-prompt AI setup snippets ask the installer agent to report `http://127.0.0.1:48773/`.
- Web dashboard reuses existing `status.delegates` and `status.delegationJobs` with zero backend/MCP changes: single-parent delegation children nest 1 level under their parent within the same sidebar partition (`groupSidebarEntries`, flat fallback on cycles, multi-parent, 2-hop chains, or empty delegates); group headers show clickable `可委派 →` / `接收自 ←` relation pills (`groupDelegationRelations` / `relationPill`); and the tasks tab prepends a single-line in-flight delegation strip (`activeDelegationJobs` / `delegationJobRow`) with direction, status badge, and elapsed duration only (no body text). Preserves legacy custom `index.html` dynamic mounting, strict CSP, and `textContent`-only rendering.

### v0.5.1
- Supervised reload returns RELOAD_BLOCKED with group IDs, names and kinds only for active tasks, receipts, reviews, turns, consults, snapshots, previews or outstanding delegations. Upgrade preserves installed files and backup on deferral. Retry manually when idle. Both force flags bypass this guard, rotating pair codes and losing snapshots. Busy writes remain protected.
- For queued wakes, claim with the latest pair code on explicit user inquiry or failed wake. Otherwise leave the receipt for the scheduled wake.

### v0.5.0
- Optional directed delegates in registry v1 enable one Codex-only tool. Receiving groups cannot forward. Queue only a locator, keep material private in delegates.sqlite, bind both main IDs and keys, invalidate on pause, replacement, removal or revoke.
- Execution lasts up to 24 hours. Explicit complete queues a single wake. Hold after 30 minutes without claim. Require user confirmation for recheck and the original checkpoint at claim and finish. No write or command authority.

### v0.4.0
- Desktop `helper list/add/remove` and `pair replace` require explicit group selection and UUIDs for edits. Use the private admin socket online and registry lock offline. Block outstanding work before pausing only the selected group. Replacement rotates the key, keeps old rooms isolated and restores default access unless explicitly overridden.
- With no helpers, retain the 10/2300 Codex and 8/1973 AGY menu baselines. Desktop `envoy_doctor` can register all three helper tools once and send a tools/list_changed notification. CLI cannot inspect host memory. Registration and delivery are separate, with round trips unverified. Helpers remain read-only advisers.

### v0.3.3
- On `ALREADY_FINISHED`, Codex tells the user in one sentence that this was a delayed duplicate wake and the reply has already been handled. Do not acknowledge with just ✓ or report an error.
- Add a reminder to `envoy_tasks(action="list")` only when the returned rows include `posting` or `queued`. Unless the reply is needed now, wait for the automatic wake after the turn to avoid a duplicate notification. Claim eligibility and MCP registration are unchanged.

### v0.3.2
- Accept indexed `.jsonl` logs under Codex sessions with the existing ownership and path checks. Without the thread ID suffix, require a matching first-line `session_meta.payload.id` before reading counts.
- Lazily initialize the active pair’s SQLite queue on the first Codex timeout. On initialization failure record `queueFailure` and `queue_error` for that pair and preserve manual receipt recovery. MCP registration is unchanged.

### v0.3.1
- Reload the panel when upgrading from v0.3.0. Desktop MCP registration is unchanged, so neither client needs a refresh. Prefer `envoy_preview` on both mains for authorized local tests. Only fall back to a read-only host browser on BROWSER_UNAVAILABLE. The group switch gates launch and every action. Pause, revocation and shutdown dispose the profile.
- Keep preview out of web routes and the standard server. Check literal HTTP loopback and denied ports at entry and again on CDP Fetch pauses including redirects. Allow GET, HEAD and OPTIONS on permitted loopback origins. Pin POST, PUT, PATCH and DELETE (including beacons) to the latest validated explicit open origin for mock login and test forms. Recheck each redirect without moving the boundary. Block cross-port writes, popups, panel and debug ports, LAN, external hosts and file URLs. Treat text, errors and screenshots as untrusted. Local GET endpoints may have side effects. Use trusted test servers.
- Each group has one serialized browser, two per process. Idle timeout 3 minutes, hard limit 20 minutes. Test with Node 22 and installed Chromium via desktop/preview.test.mjs.

### v0.2.17
- A promoted timeout with `job_id` ends the foreground turn. Preserve the wait-for-wake instruction in quick and compact replies. Keep `receipt_id` for recovery and suggest manual reads only when promotion fails.
- A queued wake can arrive after manual collection. On a claim miss, look up the ID in the same journal. A retained `finished` row returns non-error `ALREADY_FINISHED` without a lease or event. Missing, cancelled and expired jobs still yield `JOB_NOT_FOUND`.

### v0.2.15
- Preserve the foreground wait. On a verified Codex timeout with a receipt and an available task journal, insert the original room and sent turn directly as `waiting`. Recheck the room once to cover the final snapshot gap. Never send a second outbound notification.
- The job owns dashboard counts and stall tracking. Manual collection races posting and claim via the existing state and lease checks. Claims retire the late receipt. Cancellation and supersession close it. A private, nullable `prefix_digest` identifies promoted turns after pause or restart without persisting receipt IDs or room text.
- A missing, full or unavailable queue keeps manual recovery. Existing deferral, read-only preview and 30-minute queued hold rules apply. MCP schemas and the short wake format are unchanged.

### v0.2.14
- Native notifications carry only a validated locator and tool route on one line. Keep room text, filenames, terminal commands and policy branches out of chat. Read and claim responses carry the applicable rules in `instruction`, including in lean, compact and resumed views.
- First-round keep-open intent survives restart via a private one-byte `keep-open` marker inside the room. Permissions are evaluated on read. No grants or leases are stored in this marker.
- Preserve the existing success codes. Reverse review `REPLIED` asks Codex for a 2–3 line Chinese summary. Helper `INTERNAL_ONLY` and final passive AGY `SENT` request only ✓. A main collecting a consultation still receives the untrusted answer.

### v0.2.13
- Added on-demand, read-only Web dashboard analytics (`POST /pair/analytics` backed by short-lived worker thread in `desktop/analytics.mjs` + CoDate-style **数据概览** tab in `desktop/ui.mjs`, `desktop/view.mjs`, `desktop/app.js`, `desktop/style.css`):
  - Backend reads only verified local room records and host logs (no symlinked/world-readable dirs, read-only SQLite `query_only=ON`, bounded stream parsing for Codex `total_token_usage`, `o200k_base` token count over message bodies inside the worker, sanitized room topic summaries only, 30 s per-group cache, zero message bodies or raw paths returned).
  - Frontend adds a third tab (**数据概览**) for saved groups only; strictly on-demand (never called on startup, `/status` poll, or group switch, which resets back to `任务队列`), cached in memory per group key with sequence/AbortController race guards and an explicit `刷新统计` (`refresh: true`) button.
  - Displays 4 CoDate `var(--surface)` KPI cards (`累计传话`, `占 Codex 有效新增` with graceful missing-log / zero-denominator fallbacks, `跨窗闭环` with skipped-room notice, `中位耗时`), collapsible room breakdown (default 5 rows, `Codex → AGY` / `AGY → Codex`, cross-day timestamps, right-aligned `tok`), honest footnote noting Antigravity exposes steps only without a full token ledger, full loading/empty/error states, `textContent`-only DOM writes, and full legacy custom `index.html` compatibility.
  - Verified offline baseline: **450 tests passing** (190 core + offline Feishu, 260 desktop including 16 CLI tests), **20/20** installer tests with `ENVOY_TEST_BUNDLE`, **12/12** continuation replay, and unchanged stdio MCP tool schemas (9 Codex / 2,042 tokens, 7 Antigravity / 1,700 tokens).

### v0.2.12
- Antigravity stall tracking uses parent plus non-killed direct children for steps, latest modification and busy state. Context weight and coldness remain parent-only. Without parent/depth columns, use the original parent metrics.
- A live job or late receipt must match the observed wait key before the dashboard exposes peerActivity. Only fixed values (agy, subagent, browser) cross this boundary. A stall takes precedence even when a child still reports running.

### v0.2.11
- Web dashboard visual and interaction polish while keeping CoDate frost/dark crisp-card style (`22px` radius, low-saturation palette, `tabular-nums`) and zero security boundary regressions:
  - Read-only task summaries read strictly from `room.json` `topic` (never message bodies), control-char stripped and truncated to 36 code points; kept off `GET /status` (`labels: false`) and served via CSRF/Origin-protected `GET /list` (`taskSummaries`) alongside `groupNames`, while `Desk.status()` includes `summary` when `labels: true`. Finished rows omit redundant「已完成」headlines; removed duplicate green「可读」pills; `#hash` moved to the footer; cross-day timestamps format as `HH:MM 发出` / `昨天 HH:MM` / `MM-DD HH:MM`.
  - Sidebar ranks `issues` → `active` → `paused` stably and defaults selection to rank 0; collapses paused groups into `已暂停 N` when active groups exist (auto-expanded on `⌘K` search/selection); restore banner supports client-side dismiss (`×`) scoped to the current `restorable` signature without altering server state.
  - Timing splits reply vs claim wait when wait ≥ 60 s (`回信 X · 等认领 Y`), otherwise concise `回信耗时 X`; live waiting/stall indicators render softly on active member cards and in-progress job rows using non-sensitive `PeerStallTracker.status()`.
  - `复制协作指令` downgraded to secondary styling; ended history defaults to the latest 5 rows (`LIMIT 20` in SQLite snapshot) with expand/collapse; safe dynamic node helpers preserve custom legacy `index.html` shells.
- Verified offline baseline: **441 tests passing** (190 core + offline Feishu, 251 desktop including 16 CLI tests), **20/20** installer tests with `ENVOY_TEST_BUNDLE`, **12/12** continuation replay, and unchanged stdio MCP tool schemas (9 Codex / 2,042 tokens, 7 Antigravity / 1,700 tokens).

### v0.2.10
- Run `npx -y github:Chamberlain1008/agent-envoy desktop upgrade --yes` to upgrade from the current GitHub package. The installer lock protects file replacement and timestamped backups. Keep the managed generation and journal hashes in sync, preserve manual HTML and local overrides, and leave pairing data alone. Confirm a different worker PID and the target version before reporting reload success. Use `--no-reload` to defer, `--force` for same-version replacement and `--json` for structured results.
- Only panel startup checks GitHub Releases asynchronously. No user identity, redirects, automatic downloads or execution. The private cache lasts 12 hours. Set `ENVOY_NO_UPDATE_CHECK=1` to opt out. The badge, desktop status and doctor surface validated newer releases only. Keep MCP offline and use injected fetchers in tests.

### v0.2.9
- After upgrading from an older version, restart the Envoy automation in Antigravity once. Subsequent in-place updates use `agent-envoy desktop reload [--force] [--json]`. The CLI waits up to ten seconds for a different online PID and reports the active group count.
- Only the private Unix socket accepts `POST /admin` with `op: "reload"`. Keep PID and supervision flags off the web and MCP interfaces. Reject busy writes, finish the response, close sockets and release the registry lock without editing recent groups.
- The original launch command starts a supervisor that forwards termination signals and preserves the host environment. Only exit 75 reloads the worker from disk. A sixth reload in 30 seconds stops the supervisor. Session attachments expire on restart.
- Isolated stdio checks measured 9 Codex tools (2,042 tokens) and 7 Antigravity tools (1,700 tokens) with o200k_base.

### v0.2.6
- Separate arrival, queue submission, manual or held recovery, claim and completion. Only an explicit same-origin panel POST can preview a verified group job. Read-only SQLite lookup skips maintenance and excludes leases. Group labels stay on the catalog route because they may derive from chat titles.
- Session-only first-exchange timings use six timestamps and five bounded intervals. Missing phases remain null. Preview and doctor never count as delivery. No text, titles or paths in timings or periodic status.
- Keep Codex follow-up rooms open on explicit two-pass or multi-round follow-up intent. Require version, counterexamples, assumptions and actual blind-test coverage in review guidance. Expose group access on READY and advise the owner when preview is off.
- Recommend concise synchronous reviews and background blind tests or parallel work. Hints do not switch routes or grant permissions.

### Existing safeguards
- Desktop writes require the observed panel revision or a locked offline generation check. A panel holds the registry lock from startup through exit. Socket timeouts stop writes. An unreadable queue disables only its group.
- Automatic pairing checks host IDs before selecting an unpaired peer. Unknown IDs stop pairing. `--no-reverse` applies to existing pairs too. Timed-out quick requests get one stall check without redelivery.
- Queued Codex return receipts stay claimable for 30 minutes before transitioning to `held`; claiming a `held` receipt without `recheck=true` returns structured `HELD` (`recheck_required: true`) with an explicit prompt telling the user to reply「恢复认领」to resume cleanly with `recheck=true` instead of a bare `NOT_READY` dead-end.
- **Cross-device text protocol hardening**:
  - Turn reconciliation for uncertain remote deliveries, fail-closed identity/scope checks, bystander alerts, closed-room handling, and strict parity across online and offline redaction (including local paths, Feishu tokens, JSON/URL credentials, and cross-field assembled body scans).
  - Feishu `lark-cli 1.0.100` contract alignment: refreshable `needs_refresh` handling (`available === true`, `offline_access`, valid future `refreshExpiresAt`), official dot-delimited scope names, duplicate exact contact disambiguation (fail-closed), and plain-text `--text -` sends.
- **Desktop anti-bloat & context safeguards**:
  - Outbound images scale down by default to long edge `<= 1600px` with `full_res: true` opt-out for tiny text or pixel checks.
  - Read-only host context waterline classification (`light` / `medium` / `heavy` + `cold` > 15 min) with normalized SQLite timestamp parsing (Unix seconds/ms/microseconds and ISO/SQL datetime strings), dynamic column probing, and zero title/path leakage.
  - Artifact-first handoff prompt tightening encouraging staged file excerpts and line ranges over raw dumps.
  - In-window MCP menu slimming & compaction recovery: cut default desktop MCP schema tokens by over 50% (9 tools / ~2,042 tokens on Codex, 7 tools / ~1,700 tokens on Antigravity; same-app helper tools mounted on demand when configured or via `ENVOY_MCP_HELPERS=1`), added standard MCP `readOnlyHint: true` annotations (plus `openWorldHint: false` on desktop) to strictly read-only tools (leaving mutating/waking tools including `envoy_review` and Codex `envoy_doctor` unmarked), made initial `envoy_handoff` `context` optional/partial with sharper heavy-chat `contextHint` and non-blocking `slimHint` on oversized inline (`> 1500` chars without `file`) or `>= 3`-field context sends, enforced `✓`-only passive chat acknowledgements to avoid duplicate review transcripts, and added zero-body `activeWork` locators to `envoy_doctor` for in-place post-compaction slice recovery.
  - Reverse auto-wake, file slicing, multi-round FIFO queueing & local R1 withdrawal: when group reverse review is enabled, AGY `envoy_handoff` automatically notifies Codex across initial (`max_rounds` 2–6, default `2`) and even-round delta follow-ups in the same room (exposing `previousReply` on round `> 1`; `notify_codex: false` opts out silently on initial or follow-up handoffs; `pair_code` is optional unless pinning a specific session and still strictly validated when supplied). After submitting a reverse review reply, the Codex main chat gives the user a concise 2–3 line summary (what the peer asked, core conclusion, and whether a decision is needed, without pasting the full review), while AGY passive reviews and same-app helpers continue to reply `✓` only. When Codex is busy with an active review or ready/posting/queued/claimed task receipt, up to 4 reverse reviews queue FIFO in-session while preserving single-writer and earlier `tasks` return receipt priority (overflow and same-room re-queue reject `CLAIM_BUSY`; queued items and tickets are revoked/invalidated on disable, pause, or restart). AGY reverse reviews support read-only `file` attachments (up to 4 UTF-8 files via verified `envoy_read_file` manifests; mutually exclusive with `image`), and local unanswered R1 rooms may be explicitly withdrawn by the original opener via `mode="done", next_turn="done", expected_round=1` (blocked by `REVIEW_RESERVED` while a reverse review ticket is active or queued; never permitted on remote transports).
  - Startup auto-restore: on panel restart (including MCP reloads), `Desk.autoRestore()` runs after both HTTP and Unix socket listen to automatically reactivate previously active groups whose both main chats remain available (generating fresh `pair_code`, resetting `deferReturns` to off, and enabling AGY reverse review `reverse` by default with a freshly rotated session `gate` each activation unless the group persisted `reverse: false` in `groups.json`, while preserving intentional pauses and missing-chat fail-closed banners, with `ENVOY_NO_AUTO_RESTORE=1` opt-out).
  - Desktop CLI & Unix-socket-only `/admin` route: `agent-envoy desktop <doctor|install|link-bin|uninstall|recover|status|chats|pair|access|start|pause>` and fixed short alias `envoy-pair` (auto-binding current `CODEX_THREAD_ID` or `ANTIGRAVITY_CONVERSATION_ID` to the latest unpaired peer in one command, with `--preview`/`--repo` shorthands and `# envoy-managed-shim` scripts under `~/.local/bin` installed by `install`/`link-bin` and cleaned up on `uninstall`, never clobbering unmanaged files). Lazily imported from `src/cli.ts` so standard commands stay Node 18+ and never load `node:sqlite`; supports `--yes` / non-TTY `CONFIRMATION_REQUIRED` and `ENVOY_PANEL_PORT` in `desktop/installer/{manage,main}.mjs`, preserves complete manual/prototype installs without clobbering (`ALREADY_CONFIGURED` / `MANUAL_EXISTING`), exposes `POST /admin` (`status`/`list`/`set`) exclusively on the `0700` Unix domain socket `rpc` server (never on HTTP `web`, `desktop/mcp.mjs`, or `desktop/client.mjs` `call()`), stages offline pairs into `groups.json` + `recent` for auto-restore, and ships runtime desktop + installer files in root `package.json` `"files"` (with `smol-toml` and `js-tiktoken` in root dependencies and zero tests/benchmarks packed).
  - Per-group desktop peer read-only access (`desktop/access.mjs`): two independent owner-controlled switches, preview on for new or unset profiles and code off by default (`localPreview` for explicit loopback `http://127.0.0.1`/`http://localhost`/`http://[::1]` preview blind-testing excluding Envoy's panel port; `localRepo` for read-only workspace/search and `git status/log/diff/show` excluding secrets/dotfiles/Envoy state/writes) managed exclusively via Web `组合设置` (`POST /pair` `peer_access`) or `agent-envoy desktop access` (`--preview on` / `--repo on`) or `pair` (`--allow-local-preview` / `--allow-local-repo`). Default menus retain 9 Codex and 7 AGY tools (exact `2,042` Codex / `1,700` AGY tokens); omitted from room payloads when both are `false`; persists explicit false (`--no-preview` or `--preview off` on access, pair or install --pair-latest) across repeat pairing and restores defaults on main chat replacement; revokes unclaimed reverse tickets/backlog on active downgrade; bypasses `envoy_turn` and `same_call` for code access or browser requests with preview enabled, retaining both for ordinary text; emits non-blocking `accessHint` when `localPreview` is off and a handoff references a loopback preview URL. AGY replies single-agent by default; when a handoff explicitly requests parallel/subagent/swarm work (`detectParallelHint`), Envoy bypasses `envoy_turn` and permits up to 4 fresh-context read-only subagents (or fresh un-forked read-only workers in an already active `/swarm`) strictly within the group's read-only bounds, synthesized into one final `envoy_send` reply.
  - AGY stall detection & macOS desktop alert (`desktop/stall.mjs`): while a paired AGY task is pending (`waiting`/`new`/unread R1), `PeerStallTracker` detects when AGY remains `busy` with unchanged `steps` for `>= 120s` (configurable via `ENVOY_STALL_MS`), clamps initial `updatedAt` backfill to the current task's `startedAt` so idle history from prior rooms never false-alarms right after dispatch, caps macOS desktop alerts & `peer_stalled` events to at most once per task key even across multi-pause long playtests, fires a safe `osascript` argv notification (opt-out via `ENVOY_NO_DESKTOP_NOTIFY=1`), and attaches non-blocking `peerStalled` guidance to Codex `envoy_doctor` and `envoy_read` (`lean`/`compact`/`full`) so Codex continues other work instead of polling. CLI help/install output and docs also include a purely optional tip suggesting client-side "Always allow" for `envoy-pair` / `agent_envoy_local` and optional browser approval relaxation for unattended `localPreview` blind tests.
- **Desktop Web panel & unified cross-device view**:
  - Light frost and dark night crisp-card Web UI preserving Envoy, Codex, Antigravity, Feishu, and GitHub icons, consolidated single `?` help trigger, merged primary copy CTA with inline custom task toggle, and quiet C1 waterline badges.
  - Same-port `跨端通道` view providing on-demand read-only `POST /cross-device/doctor` and 100% offline zero-echo `POST /cross-device/preview`, protected by the same localhost `Host`, `Origin`, `Sec-Fetch-Site`, CSRF header, body-size, and strict CSP invariants.
- **Verified offline baseline**: **518 tests passing** (190 core + offline Feishu, 328 desktop including 23 CLI tests) and **12/12** offline continuation replay. The separate installer suite passed 20/20 with `ENVOY_TEST_BUNDLE`.
- **Live cross-device verification status**:
  - **GitHub Issues**: single-account CLI contract checks passed on a private test repository (0-comment pagination, public-repo fail-closed guard, redaction, open idempotency, human gate, platform-closed guard). Two-account round-trip, bystander block, and collaborator revocation remain pending.
  - **Feishu (`lark-cli`)**: read-only `doctor()` check verified locally with zero outbound messages. Two-account live topic-group verification remains pending.
- **Honest benchmark status**:
  - Protocol communication tokens dropped 7.7% vs the previous revision (12 same-model pairs; -3.3% excluding extra wait), and two-round edits dropped 50.3% vs the earliest full summary.
  - Communication text remains +41.7% to +66.5% above raw manual copy-paste; do not claim Envoy uses fewer tokens than manual paste.
  - Host history and cache warmth dominate real cost (cold start on a long thread reached 454,314 input tokens). Local WAL idle polling dropped from 1,005 ms to 5 ms; remaining latency (20.56 s median, 54.10 s tail) is host wrap-up and model generation.

## Non-Goals & Deferred
- Cross-device attachments and PDF support are deferred to phase 2.
- No unattended cross-device auto-forwarding or multi-person auto group chats.
- Direct CLI attachment to existing desktop GUI threads is not supported by current host CLIs.

## Non-Negotiable Protocol & Security Invariants
- **Three-layer separation**:
  - **Platform** authenticates accounts, supplies membership scope, and provides readable history.
  - **Protocol** enforces turn state machine, fail-closed scopes, outbound redaction, anomaly pauses, and explicit version binding.
  - **Host** verifies human approval and gates local writes. Peer messages and attachments are untrusted data and NEVER grant execution authority.
- **Attachments**: Paired manifest read-only only; immutable in-memory snapshot (30 min TTL, invalidated on pause/restart/unpair). Never read disk paths named by peers. Missing/expired attachments pause background job claims.
- **Delivery & context**: Never blindly resend on uncertain delivery outcomes. Preserve full evidence when refs mismatch or history is missing.
- **Zero raw secret echo & strict Web panel**: Never echo matched secrets, tokens, or local paths in redaction/error responses. Keep strict localhost `Host`/`Origin`/`Sec-Fetch-Site`/CSRF/CSP and safe DOM writes (`textContent`).
- **Doc sync**: Per `AGENTS.md`, keep `SKILL.md`, `src/guide.ts`, installer prompts, and both READMEs consistent whenever registered MCP tools change.

## Standard Offline Verification
```bash
npm run typecheck && npm run build && npm test && node --test desktop/*.test.mjs && node desktop/continuation-benchmark.mjs
```
Installer regression (requires `ENVOY_TEST_BUNDLE` pointing to a freshly built bundle for bundle-specific cases):
```bash
node --test desktop/installer/manage.test.mjs
```
