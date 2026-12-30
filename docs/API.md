# API contract (v0.1)

All routes are local, JSON, no auth (the server binds to 127.0.0.1 by default).

- `GET /api/health` → `{ ok: true, name: "agent-hub-console", version }`
- `GET /api/platforms` → `PlatformInfo[]`
  - built-in detected platforms plus manually registered platform instances.
- `POST /api/platforms` body `PlatformCreateInput` → `PlatformInfo`
  - Supported adapter values: `codex`, `workbuddy`, `dsh`.
  - Adds a manually configured platform instance with a home path.
- `PATCH /api/platforms/:id` body `PlatformUpdateInput` → `PlatformInfo`
- `DELETE /api/platforms/:id` → 204
- `GET /api/sessions?platform=<platformId>&limit=100` → `{ sessions: SessionSummary[] }`
  - `platform` is optional. Newest sessions first.
- `GET /api/sessions/:platformId/:sessionId` → `SessionDetail`
  - Session ids must be URL-encoded by the client.
- `GET /api/projects` → `ProjectInfo[]`
- `GET /api/projects/:slug` → `ProjectInfo`
- `PUT /api/projects/:slug/lead` body `{ lead: string | null }` → `ProjectInfo`
  - The lead is stored in `协作/bus/projects/<slug>/settings.json`.
  - Lead must be an enabled, available platform instance; `null` clears it.
- `POST /api/refresh` → `{ ok: true }`
  - Invalidates server-side scan caches.

All errors are `{ error: string }` with an appropriate HTTP status.
