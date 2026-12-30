# Session providers

Each provider exports a `SessionProvider` from `./types.ts`.

- `codex.ts` — reads `<platform.home>/sessions/**/rollout-*.jsonl`.
- `workbuddy.ts` — reads `<platform.home>/projects/**/*.jsonl`.
- `dsh.ts` — reads raw DSH `.dsh/sessions/**/session.v4.jsonl.zstd` (multi-frame zstd via `zstddec` WebAssembly)
  and falls back to the AgentHub journal at `流水/log/journal/dsh` (legacy `流水/journal/dsh`).

Providers must not mutate source platform data. They should stream large JSONL files,
cap returned events for very large sessions, and never expose credential material.
