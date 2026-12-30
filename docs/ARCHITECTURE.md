# Architecture

AgentHub Console is a **standalone local control console** for multiple AI agent platforms. It is not a plugin inside DSH or Codex. Platforms are independently connected and shown side by side.

## Boundaries

- **AgentHub** (local folder, optionally another path via `AGENTHUB_HOME`) is the durable project/rule/handoff store.
- **AgentHub Console** is a local web application. It reads platform sessions and AgentHub projects, and writes only:
  - platform registry: `<AGENTHUB_HOME>/机器/state/agent-console/platforms.json`
  - project lead: `<AGENTHUB_HOME>/协作/bus/projects/<slug>/settings.json`
- Platform session stores (Codex, WorkBuddy, DSH) are read-only. The console never modifies them.

## Layers

```text
Browser UI (React)
    ↓ /api
Node/Express API
    ├─ AgentHub projects + lead
    ├─ platform registry / detection
    └─ session aggregation
          ├─ Codex provider   → ~/.codex/sessions/**/*.jsonl
          ├─ WorkBuddy provider → ~/.workbuddy/projects/**/*.jsonl
          └─ DSH provider     → $DSH_HOME/sessions/**/*.jsonl.zstd (raw, multi-frame, zstddec WASM)
                                + AgentHub 流水/log/journal/dsh fallback
```

## Lead (initiator) semantics

- There is **no fixed default lead**.
- A project's lead is a platform instance chosen by the user at run time.
- Only installed, enabled platforms are offered; the UI can show cost/capability hints without hardcoding a hierarchy.
- The lead is stored per project in `settings.json`. `null` means "not chosen".
- Changing the lead is a control-plane action; existing sessions are not modified.

## Session provider contract

Every platform adapter implements the interface in `src/server/sessions/types.ts`:

- `listSessions(platform, agenthubHome, limit?)`
- `getSession(platform, sessionId, agenthubHome)`

Providers must:

- stream JSONL and bound memory for very large files;
- normalize timestamps to ISO and map records to `TranscriptEvent`;
- return `SessionDetail.source = 'raw' | 'journal'`;
- tolerate corrupt lines/files without failing the whole scan;
- not return credentials or secret material;
- not mutate source platform data.

## Platform registry

Built-in adapters in v0.1: `dsh`, `codex`, `workbuddy`.

Automatic detection uses the environment homes (`CODEX_HOME`, `WORKBUDDY_DATA_HOME`, `DSH_HOME`). The user can also add manual instances of these adapters with a custom home path. The model is deliberately extensible: a future ACP or A2A adapter can be added beside these without changing the UI's lead selector.

## Context

v0.1 keeps the original local session files as the raw source of truth and displays their normalized transcript. AgentHub project cards remain the durable task/handoff source. Future versions can add context snapshots/pinning into AgentHub without replacing the source logs.

## Security

- The server binds to `127.0.0.1` by default and has no authentication in v0.1.
- It is a single-user local tool; do not expose it to an untrusted network without adding auth.
- Secrets, auth files, and raw platform credential stores are not copied into the repository.

## v0.1 scope

- detect DSH/Codex/WorkBuddy installed locally;
- manual extra platform instances for those adapters;
- display platform status and sessions;
- display user/assistant messages, tool calls/results and available reasoning/status;
- project list, tasks and dynamic lead selection;
- no default lead, no automatic platform hierarchy;
- license intentionally pending;
- no direct task execution from the console yet.
