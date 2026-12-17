# Security Policy

## Threat Model & Boundaries

- `session-mesh` runs under the current OS user's permissions on a single developer machine and uses PostgreSQL 17 for durable state.
- Caller identity for write commands (`register`, `send`, `inbox`, `ack`, `watch`, `lock`, `unlock`) is taken from runtime environment variables (`ANTIGRAVITY_CONVERSATION_ID`, `CLAUDE_SESSION_ID`), not self-declared CLI flags, and prevents accidental impersonation by agents. It is **not** a multi-tenant OS security boundary across untrusted OS users.
- Transcript readers (`src/fs-safe.mjs`) reject symlinks/reparse points and path traversal outside configured root directories, strip internal `thinking` and raw tool arguments, scrub live environment secrets and common token patterns, and wrap untrusted text in randomized `<untrusted ... nonce=...>` delimiters.

## Reporting a Vulnerability

Please do not open public GitHub issues with exploit payloads, credentials, or private transcripts. Report vulnerabilities privately via GitHub Security Advisories on this repository.
