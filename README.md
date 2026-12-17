# session-mesh

**Cross-agent visibility, PostgreSQL 17 transcript indexing/FTS, async mailbox, and prompt routing across Antigravity Desktop and Claude Code — without leaving your native IDE or terminal.**

## Why `session-mesh`

When you run multiple AI coding tabs across repositories and tools (Antigravity Desktop tabs + Claude Code terminals), sessions are blind to each other and collide on shared branches.

`session-mesh` provides one lightweight **Node.js + PostgreSQL 17** control plane with pluggable session drivers:

| Capability | Antigravity Desktop (`agy:`) | Claude Code (`claude:`) |
|---|---|---|
| Discover live/recent sessions | Yes (`ConversationService` + disk) | Yes (`~/.claude/projects` JSONL) |
| Incremental PG17 transcript sync | Yes (byte-offset, O(1) skip) | Yes (byte-offset, O(1) skip) |
| Cross-session PG17 full-text search | Yes (GIN `tsvector`) | Yes (GIN `tsvector`) |
| Safe summary / steps peek (`<untrusted>`) | Yes | Yes |
| Async mailbox + `LISTEN`/`NOTIFY` watch | Yes | Yes |
| Cooperative fenced workspace leases | Yes | Yes |
| Direct prompt injection (`prompt`) | No* (`send` + `watch` wakeup) | Yes (`claude --resume`) |

*\*Antigravity Desktop's `ConversationService` intentionally exposes `CreateConversation` / `ListConversations` / `GetConversation` without injecting prompts into existing GUI tabs.*

### How `session-mesh` compares

- **vs. in-session `/swarm`:** `/swarm` spawns sub-workers inside *one* parent task DAG. `session-mesh` connects *independent top-level sessions* across tools and repositories.
- **vs. Orca ADE:** Orca wraps CLI binaries inside its own Electron IDE and PTY runtime. `session-mesh` stays headless so you keep Antigravity Desktop, Claude Code CLI, and your own terminal untouched while sharing one PostgreSQL 17 index and bus.

---

## Requirements

- **Node.js** `>= 22`
- **PostgreSQL 17** (for durable indexing, GIN search, `LISTEN`/`NOTIFY` mailbox, and leases — `doctor`, `sessions`, `peek --disk`, and `prompt` also work without PG)

---

## Installation

```bash
git clone https://github.com/inanitynoupcase/session-mesh.git
cd session-mesh
npm install --production
npm link   # exposes `session-mesh` globally
```

On Windows, you can also put a tiny `session-mesh.cmd` wrapper on `PATH`:

```bat
@echo off
node "C:\path\to\session-mesh\src\cli.mjs" %*
```

---

## PostgreSQL 17 Setup

1. Create a dedicated least-privilege database role and database (`scram-sha-256`):

```sql
CREATE ROLE session_mesh WITH LOGIN PASSWORD '<STRONG_LOCAL_PASSWORD>';
CREATE DATABASE session_mesh OWNER session_mesh;
\c session_mesh
GRANT CREATE, USAGE ON SCHEMA public TO session_mesh;
```

2. Store credentials in your OS `.pgpass` / `pgpass.conf` file (or pass `SESSION_MESH_DATABASE_URL` per session; never commit credentials or set user-wide `PGPASSWORD`):

- **macOS / Linux (`~/.pgpass`, `chmod 600 ~/.pgpass`):**
  ```text
  127.0.0.1:5432:session_mesh:session_mesh:<STRONG_LOCAL_PASSWORD>
  ```
- **Windows (`%APPDATA%\postgresql\pgpass.conf`):**
  ```text
  127.0.0.1:5432:session_mesh:session_mesh:<STRONG_LOCAL_PASSWORD>
  ```
  ```powershell
  icacls "$env:APPDATA\postgresql\pgpass.conf" /inheritance:r /grant:r "$($env:USERNAME):F"
  ```

3. Verify drivers, apply schema migration, and run the first incremental sync:

```bash
session-mesh doctor
session-mesh init
session-mesh sync
```

---

## CLI Reference

```bash
# Environment & driver diagnostics
session-mesh doctor [--json]

# List Antigravity + Claude Code sessions (auto-syncs PG17 incrementally by default)
session-mesh sessions [--driver all|antigravity|claude-code] [--no-sync] [--limit 50] [--json]

# Full-text search across synced Antigravity & Claude Code transcripts
session-mesh search "postgres deadlock" [--driver all|antigravity|claude-code] [--limit 15] [--json]

# Peek redacted summary or last N visible steps from another session
session-mesh peek agy:26021630 --summary
session-mesh peek claude:b7fe9e89 --steps 8

# Directly continue/prompt a Claude Code session in plan mode
session-mesh prompt claude:b7fe9e89 "Verify schema boundary in README.md"

# Async mailbox (caller identity read from ANTIGRAVITY_CONVERSATION_ID or CLAUDE_SESSION_ID)
session-mesh send --to agy:85472405 --kind ask --send-key "handoff-1" "Ready for API check"
session-mesh inbox --count
session-mesh inbox
session-mesh ack 12

# Wait with 0 polling overhead on PG17 LISTEN/NOTIFY (prints metadata only, exits for agent wakeup)
session-mesh watch [--max-hours 12] [--json]

# Cooperative fenced leases across shared repositories
session-mesh lock "repo:app:main" --ttl 1800 --note "migrating auth"
session-mesh lock "repo:app:main" --renew --fence 1 --ttl 1800
session-mesh unlock "repo:app:main" --fence 1
session-mesh locks

# Circuit breaker & orphan cleanup
session-mesh pause
session-mesh resume
session-mesh gc
```

### Environment Variables

- `SESSION_MESH_DATABASE_URL`: Optional PostgreSQL connection string overriding `.pgpass` / `pgpass.conf`.
- `SESSION_MESH_AGY_ROOT`: Override Antigravity brain directory (default `~/.gemini/antigravity/brain`).
- `SESSION_MESH_CLAUDE_ROOT`: Override Claude Code projects directory (default `~/.claude/projects`).
- `SESSION_MESH_CLAUDE_EXCLUDE`: Comma-separated directory name substrings excluded from Claude Code discovery.
- `CLAUDE_BIN`: Explicit path to the `claude` CLI binary.

---

## Security & Privacy Guarantees

- **Identity bound to runtime environment:** Write/mailbox operations require `ANTIGRAVITY_CONVERSATION_ID` or `CLAUDE_SESSION_ID` from the shell environment and reject self-declared `--from` flags.
- **Notification vs. payload separation:** `pg_notify('session_mesh', ...)` carries no message body; `watch` prints only unread counts and sanitized metadata (`id`, sender, sanitized title `<= 60 chars`, `kind`, timestamp) and marks `notified_at` (separate from `acked_at`) to avoid re-wake loops.
- **Anti-loop triggers in PostgreSQL:** Enforces `hop <= 3`, `<= 15` messages per 10 minutes per sender, and the `session_mesh.control.paused` circuit breaker.
- **Path & transcript hygiene:** Rejects symlinks/reparse points and path traversal, skips incomplete trailing lines, strips `thinking` blocks and raw tool arguments, scrubs live environment secrets + token patterns (`sk-`, `ghp_`, `AKIA`, JWT, private keys, DB URLs), and wraps cross-session text inside randomized `<untrusted src=... nonce=...>` blocks.

---

## Tests

```bash
npm run test:unit   # Fast unit tests (no database required)
npm test            # Full suite including live PostgreSQL 17 integration tests
```

## License

[MIT](LICENSE)
