# PLAN: Private, Authenticated MCP Server for JobOps

Status: Ready for implementation
Repo: `/Volumes/Krypton/dev/personal/experimental/job-ops`
Date: 2026-12-12

## 1. Architectural Assessment

### Current state (verified by reading source)

- **Existing public MCP precedent** — `orchestrator/src/server/ojcp.ts` implements a Streamable-HTTP MCP server (`createOjcpServer(req)` → `StreamableHTTPServerTransport` → `ojcpMcpHandler`), mounted in `orchestrator/src/server/app.ts` at `app.all("/ojcp/mcp", ojcpMcpHandler)`. It bypasses the JWT auth guard via an explicit entry in `isPublicReadOnlyRoute` (`POST /ojcp/mcp → true`). This is the exact transport pattern to reuse; `ojcp.ts` stays untouched.
- **Auth** — JWT sessions (`orchestrator/src/server/auth/jwt.ts`: `signToken`, `verifyToken`, `blacklistToken`; password hashing in `auth/password.ts` via scrypt). The app-level guard is `createAuthGuard()` in `app.ts`, which only understands JWT Bearer tokens and sets request context via `runWithRequestContext({ userId, tenantId, username, isSystemAdmin })`.
- **Tenancy** — request-scoped via `AsyncLocalStorage` in `orchestrator/src/server/infra/request-context.ts` (`runWithRequestContext`, `getTenantId`, `getUserId`, `getRequestId`). Consumed by `orchestrator/src/server/tenancy/context.ts` (`getActiveTenantId`) and `tenancy/private-scope.ts` (`getPrivateDataScope`, `privateDataScopeFilter`). Every repository/service in scope (jobs, pipeline, settings, watchlist, profile) derives its tenant/user scope from this context — **no thread-through of tenant as a parameter is needed**.
- **DB** — SQLite via `better-sqlite3` + Drizzle. Schema in `db/schema.ts`; migrations are a single idempotent raw-SQL array in `db/migrate.ts` (plus guard helpers `tableExists`/`tableHasColumn`). All private tables carry `tenant_id` + `user_id`.
- **Services behind each scope's routes** (all call repositories directly, no HTTP loopback):
  - Jobs: `repositories/jobs.ts` (`getJobListItems`, `getJobById`, `updateJob`, `createJob`, `listJobNotes`, `createJobNote`, `updateJobNote`, `getJobStats`), `services/jobs/actions.ts` (`executeJobActionForJob`), `services/applicationTracking.ts` (`transitionStage`, `getStageEvents`, `getTasks`).
  - Pipeline: `pipeline/index.ts` → `orchestrator.ts` (`runPipeline`, `getPipelineStatus`, `requestPipelineCancel`, `summarizeJob`, `generateFinalPdf`, `processJob`), `progress.ts` (`getProgress`). Tenant scoping is internal via `getPrivateDataScope().scopeKey` (`getPipelineScopeKey`, `getProgress`).
  - Tailoring/CV: `pipeline/orchestrator.ts` (`summarizeJob`, `generateFinalPdf`), `services/summary.ts` (`generateTailoring`), `services/pdf.ts`.
  - Watchlist: `repositories/watchlist.ts` (`listWatchlistSelectedSources`, `replaceWatchlistSelectedSources`), `config/career-boards.ts` (`listCareerBoardSources`).
  - Settings/profile: `services/settings.ts` (`getEffectiveSettings`), `services/settings-update.ts` (`applySettingsUpdates`), `services/profile.ts` (`getProfile`, `clearProfileCache`).
- **Manual job add** — `api/routes/manual-jobs.ts` `POST /import` composes `jobsRepo.createJob` + `processJob`; `services/manualJob.ts` (`inferManualJobDetails`).
- **API contract** — `{ ok, data/error, meta.requestId }` via `infra/http.ts` (`ok`, `fail`); `AppError` codes in `infra/errors.ts`.
- **Tests** — Vitest. `api/routes/test-utils.ts` (`startServer`/`stopServer`) with `JOBOPS_TEST_AUTH_BYPASS=1` by default and a real-auth path via `BASIC_AUTH_USER/PASSWORD` + `JWT_SECRET` + `JOBOPS_TEST_AUTH_BYPASS=0` (see `tenant-isolation.test.ts`). MCP JSON-RPC test pattern in `ojcp.test.ts` (`callMcp` helper).
- **Docs** — `docs-site/docs/features/*.md`, frontmatter `id/title/description/sidebar_position`, 5-section structure; sidebar in `docs-site/sidebars.ts`.
- **Client settings** — `client/pages/SettingsPage.tsx` (nav groups `SETTINGS_NAV_GROUPS`, `SettingsSectionId`, section components under `pages/settings/components/`).

### Constraints

- Fork policy: new functionality goes in **new modules**; only small integration hooks touch upstream files (`app.ts`, `db/migrate.ts`, `db/schema.ts`, `sidebars.ts`, `SettingsPage.tsx`).
- "No delete tools": the **MCP tool surface** exposes no destructive/delete capability. (Token revocation is done through the web API, not an MCP tool.)
- Multi-tenancy: tokens are bound to user + tenant/workspace; the MCP request context must set both before any repo/service call.

## 2. Recommended Design

Add a **new private MCP server** (`orchestrator/src/server/mcp/`), authenticated by **opaque personal API tokens** (not JWT), mounted at `POST /mcp` (Streamable HTTP). It reuses the OJCP transport pattern and calls the same services/repos the web routes call, scoped by the token's user+tenant set into request context.

### Token design

- Raw token: `jobops_` + 32 random bytes base64url (`node:crypto.randomBytes`). High entropy, so lookups hash with **SHA-256** (fast constant-time-equivalent indexed lookup, distinct from the scrypt used for low-entropy passwords). Never log or return the hash.
- Shown once: the raw token is returned only on creation. Subsequent reads return only `{ id, name, prefix, createdAt, lastUsedAt, revokedAt, expiresAt }`.
- Bound to `tenantId` + `userId`; revocable (`revokedAt`), optional expiry (`expiresAt`), `lastUsedAt` tracked.
- Fixed permission set: read + write (no delete). No per-tool scoping in v1.

### Token auth flow (inside the MCP handler)

1. Read `Authorization: Bearer <raw>`; if absent/malformed → JSON-RPC error (or 401 on the HTTP layer), never a raw throw.
2. `hash = sha256(raw)`; look up `mcp_api_tokens` where `tokenHash = hash AND revokedAt IS NULL AND (expiresAt IS NULL OR expiresAt > now)`.
3. Load `usersRepo.getUserById(userId)`; reject if missing or `isDisabled`.
4. `runWithRequestContext({ userId, tenantId, username, isSystemAdmin }, () => transport.handleRequest(req, res, req.body))`.
5. On success, `touch` `lastUsedAt`.

Step 4 is the single integration point that makes every downstream repo/service resolve the correct tenant — no other plumbing required.

## 3. Component Responsibilities

### New files (all under `orchestrator/src/server/mcp/` unless noted)

| File                 | Responsibility                                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp/tokens.ts`      | Token create/verify/hash/revoke/CRUD against the `mcp_api_tokens` table (Drizzle). Exports `createApiToken`, `findTokenByHash`, `listApiTokens`, `revokeApiToken`, `touchApiTokenLastUsed`. |
| `mcp/auth.ts`        | `resolveTokenAuth(req)` → auth context or null (header parse, hash lookup, user load, disabled check).                                                                                      |
| `mcp/tools.ts`       | `MCP_TOOLS: Tool[]` (name + JSON-schema inputSchema, `readOnlyHint`/`destructiveHint` annotations) and the zod input schemas.                                                               |
| `mcp/handlers.ts`    | `createMcpServer(req, auth)` + `privateMcpHandler` (transport wiring, request-context wrapping, JSON-RPC error envelope, logging/requestId).                                                |
| `mcp/index.ts`       | Barrel exports (`privateMcpHandler`, `privateMcpManifestHandler`, `__resetMocksForTests`).                                                                                                  |
| `mcp/tokens.test.ts` | Token repo unit tests (hash, revoke, expiry, tenant isolation of list).                                                                                                                     |
| `mcp/server.test.ts` | End-to-end MCP tests (auth 401, tenant isolation, each tool happy path) using `startServer` + a seeded token.                                                                               |

### Modified files (small integration hooks only)

| File                                                                                                            | Change                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db/schema.ts`                                                                                                  | Add `mcpApiTokens` table + `McpApiTokenRow`/`NewMcpApiTokenRow` types.                                                                                                                                                                                                                |
| `db/migrate.ts`                                                                                                 | Add one `CREATE TABLE IF NOT EXISTS mcp_api_tokens (...)` entry + indexes to the `migrations` array (idempotent, no `ALTER` on old DBs).                                                                                                                                              |
| `app.ts`                                                                                                        | (a) import handlers; (b) add `if (normalizedMethod === "POST" && normalizedPath === "/mcp") return true;` to `isPublicReadOnlyRoute`; (c) mount `app.all("/mcp", privateMcpHandler)` and `app.get("/.well-known/jobops-mcp.json", privateMcpManifestHandler)` next to the OJCP mount. |
| `api/routes.ts`                                                                                                 | Register `mcpTokensRouter` under `/api/mcp`.                                                                                                                                                                                                                                          |
| `api/routes/mcp-tokens.ts` (new)                                                                                | Token CRUD routes (see §6).                                                                                                                                                                                                                                                           |
| `sidebars.ts` + new `docs/features/mcp-api-access.md`                                                           | Docs (see §10).                                                                                                                                                                                                                                                                       |
| `client/pages/SettingsPage.tsx` + new `pages/settings/components/ApiTokensSection.tsx` + `client/api` additions | Minimal UI (see §7).                                                                                                                                                                                                                                                                  |

## 4. Endpoint Path & Auth Integration

- **Streamable HTTP endpoint**: `POST /mcp` (JSON-RPC over POST; `enableJsonResponse: true` like OJCP). Mounted with `app.all("/mcp", privateMcpHandler)`; handler returns 405 + JSON-RPC error for non-POST.
- **Bypass of JWT guard**: `POST /mcp` is added to `createAuthGuard().isPublicReadOnlyRoute` (one line), exactly like `POST /ojcp/mcp`. `GET /mcp` already passes the guard (non-`/api/` GET is public), so SSE-mode GET also reaches the handler. The handler performs its **own** token auth — the JWT guard is deliberately not used for this endpoint.
- **Manifest**: `GET /.well-known/jobops-mcp.json` returns `{ mcp_endpoint, tools: <names>, auth: { required: true, type: "bearer" } }` (public; tool names only).
- **Token CRUD (web UI, JWT-protected)**: under `/api/mcp` via the normal `apiRouter`, so the existing JWT auth guard protects management. `DELETE /api/mcp/tokens/:id` revokes (this is the web API, not an MCP tool).

## 5. Token Table Schema + Migration

### `db/schema.ts`

```ts
export const mcpApiTokens = sqliteTable(
  "mcp_api_tokens",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    tokenPrefix: text("token_prefix").notNull(), // e.g. first 8 chars after "jobops_"
    expiresAt: text("expires_at"), // null = never
    lastUsedAt: text("last_used_at"),
    revokedAt: text("revoked_at"),
    createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
    updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
  },
  (table) => ({
    tokenHashUnique: uniqueIndex("idx_mcp_api_tokens_token_hash_unique").on(
      table.tokenHash,
    ),
    tenantUserIndex: index("idx_mcp_api_tokens_tenant_user").on(
      table.tenantId,
      table.userId,
    ),
  }),
);
export type McpApiTokenRow = typeof mcpApiTokens.$inferSelect;
export type NewMcpApiTokenRow = typeof mcpApiTokens.$inferInsert;
```

### `db/migrate.ts`

Add to the `migrations` array (matching the existing raw-SQL + idempotent style):

```sql
CREATE TABLE IF NOT EXISTS mcp_api_tokens (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  expires_at TEXT,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)
```

Plus:

```sql
CREATE INDEX IF NOT EXISTS idx_mcp_api_tokens_tenant_user
  ON mcp_api_tokens(tenant_id, user_id)
```

`CREATE TABLE IF NOT EXISTS` + `CREATE INDEX IF NOT EXISTS` are re-run safe; no backfill needed (new table). This is the standard pattern already used for `auth_sessions`, `pipeline_search_presets`, etc.

## 6. Token CRUD API Routes (`api/routes/mcp-tokens.ts`)

Mounted at `/api/mcp` (JWT-protected; scoped to the authenticated user's tenant via `getPrivateDataScope()`).

- `POST /api/mcp/tokens` — body `{ name: string(1..80) }` → creates token; returns `{ id, name, token: <raw shown once>, prefix, createdAt, expiresAt }` (201). Uses `ok(...)`; `meta.requestId` added automatically.
- `GET /api/mcp/tokens` — lists the caller's tokens (never the hash/raw) as `{ tokens: [...] }`.
- `DELETE /api/mcp/tokens/:id` — revokes if owned by caller's tenant; 404 if absent/foreign. Returns `{ revoked: true }`.

Validation via zod; errors via `fail(res, badRequest(...))` / `notFound(...)`. All routes follow the `{ ok, data/error, meta.requestId }` contract and log with `route` + `requestId`.

## 7. Minimal Settings UI

- New section component `client/pages/settings/components/ApiTokensSection.tsx` (standalone, like `BillingSettingsSection` — not part of the `UpdateSettingsInput` form): lists tokens (name, prefix `jobops_ab12…`, created, last used, revoke button) and a "Create token" input → shows the raw token once with a copy button.
- API client additions in `client/api` (mirroring existing `getSettings`/`updateSettings`): `listMcpTokens()`, `createMcpToken({ name })`, `revokeMcpToken(id)`.
- `SettingsPage.tsx`: add `SettingsSectionId "api-tokens"` + a nav descriptor (label "API & MCP", searchTerms `["mcp", "token", "api key", "agent", "claude", "cursor"]`) under the "Integrations" group, and render `<ApiTokensSection />` for that section. No changes to the settings form/save flow.

## 8. Tool List (exact names, zod schemas, service calls)

All tool handlers run inside `runWithRequestContext(authContext)`. Error mapping: `AppError`/`z.ZodError` → MCP `McpError` with `code -32000` and a sanitized `data` envelope (mirroring OJCP's `ojcpError`); unexpected errors → `provider_error`. No raw stack/body in error `details`.

Read/write hinting via `annotations: { readOnlyHint, destructiveHint }` (no tool is destructive in v1).

### Jobs

| Tool                 | Zod input                                                                                                                                                                                                                                 | Service call                                                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `jobs_list`          | `{ status?: z.enum(JobStatus), limit?: z.int(1..200).default(50), offset?: z.int(0).default(0) }`                                                                                                                                         | `jobsRepo.getJobListItems(status ? [status] : undefined)` + `jobsRepo.getJobStats()`; apply `offset`/`limit` in memory.        |
| `jobs_get`           | `{ job_id: z.string().min(1) }`                                                                                                                                                                                                           | `jobsRepo.getJobById(job_id)`; `hydrateJobPdfFreshness` (from `routes/jobs/shared.ts`); 404 → `NOT_FOUND`.                     |
| `jobs_update_status` | `{ job_id, status: z.enum(JobStatus) }`                                                                                                                                                                                                   | `jobsRepo.updateJob(job_id, { status })` (auto-sets `readyAt`/`appliedAt`).                                                    |
| `jobs_set_outcome`   | `{ job_id, outcome: z.enum(APPLICATION_OUTCOMES).nullable(), closedAt?: z.int().nullable() }`                                                                                                                                             | `jobsRepo.updateJob(job_id, { outcome, closedAt })` — mirrors `PATCH /api/jobs/:id/outcome`.                                   |
| `jobs_record_stage`  | `{ job_id, to_stage: z.enum([...APPLICATION_STAGES, "no_change"]), occurred_at?: z.int().nullable(), metadata?: stageEventMetadataSchema.nullable(), outcome?: z.enum(APPLICATION_OUTCOMES).nullable() }`                                 | `applicationTracking.transitionStage(job_id, to_stage, occurred_at, metadata, outcome)` — mirrors `POST /api/jobs/:id/stages`. |
| `jobs_add_manual`    | `{ title, employer, jobUrl, applicationLink?, location?, salary?, deadline?, jobDescription, jobType?, jobLevel?, jobFunction?, disciplines?, degreeRequired?, starting?, autoTailor?: boolean }` (bounds mirror `manualJobImportSchema`) | `jobsRepo.createJob({ source: "manual", ... })`; if `autoTailor` → `processJob(id, { analyticsOrigin: "manual_job_create" })`. |
| `jobs_list_notes`    | `{ job_id }`                                                                                                                                                                                                                              | `jobsRepo.listJobNotes(job_id)`.                                                                                               |
| `jobs_add_note`      | `{ job_id, title: z.string(1..120), content: z.string(1..20000) }`                                                                                                                                                                        | `jobsRepo.createJobNote({ jobId, title, content })`.                                                                           |
| `jobs_update_note`   | `{ job_id, note_id, title, content }`                                                                                                                                                                                                     | `jobsRepo.updateJobNote({ jobId, noteId, title, content })`.                                                                   |

### Pipeline

| Tool              | Zod input                                                                                                                                                                                                                                                                                                       | Service call                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pipeline_status` | `{}`                                                                                                                                                                                                                                                                                                            | `getPipelineStatus()` + `pipelineRepo.getLatestPipelineRun()` + `getProgress()`.                                                                                                                                                                                                                                                                                                                     |
| `pipeline_run`    | `{ topN?, minSuitabilityScore?, sources?: z.array(pipelineSourceSchema).min(1), searchTerms?: z.array(z.string().min(1)), scoringInstructions?, country?, cityLocations?, proximity?, workplaceTypes?, searchScope?, matchStrictness?, runBudget?, watchlistSelectedSourceIds? }` (mirrors `runPipelineSchema`) | Reuse route composition: `createLocationIntent`, `ensurePipelineSearchTerms`, source validation via `getExtractorRegistry()` + `planLocationSources`, `reserveHostedUsage({ action: "pipeline_run" })`, then `runPipeline(config, { hostedUsageReservationId })` fired in background with `runWithRequestContext`. `runPipeline` returns `{ success:false, error }` if already running → `CONFLICT`. |
| `pipeline_cancel` | `{}`                                                                                                                                                                                                                                                                                                            | `requestPipelineCancel()` → map `accepted:false` to `CONFLICT`.                                                                                                                                                                                                                                                                                                                                      |

### Tailoring / CV

| Tool               | Zod input                                                                                                              | Service call                                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `tailor_job`       | `{ job_id, force?: z.boolean().default(false), fields?: z.array(z.enum(["summary","headline","skills","projects"])) }` | `summarizeJob(job_id, { force, fields })` — mirrors `POST /api/jobs/:id/summarize`.                                               |
| `generate_job_pdf` | `{ job_id }`                                                                                                           | `generateFinalPdf(job_id, { requestOrigin: null, analyticsOrigin: "generate_pdf" })` — mirrors `POST /api/jobs/:id/generate-pdf`. |

### Watchlist

| Tool                     | Zod input                                                                                                                                                                                              | Service call                                                                                                                                                                                                                                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `watchlist_list_sources` | `{}`                                                                                                                                                                                                   | `watchlistRepo.listWatchlistSelectedSources()` + `listCareerBoardSources()` (hydrate via `hydrateWatchlistSelectedSources` from `watchlist/results.ts`).                                                                                                                                                                    |
| `watchlist_set_sources`  | `{ selections: z.array(z.object({ catalogSourceId?: z.string().nullable(), sourceType: z.string(1..120), label?: z.string().nullable(), careersUrl: z.string().url() })).max(MAX_WATCHLIST_SOURCES) }` | Normalize (dedupe by URL, catalog/`sourceType` validation via `getWatchlistSourceAdapter`) then `watchlistRepo.replaceWatchlistSelectedSources({ selections })`. Recommend extracting the route's normalization into a shared helper `services/watchlist-selections.ts` reused by both the route and the tool (small hook). |

### Settings & Profile

| Tool              | Zod input                                                                                                                   | Service call                                                                                                                                                                                                                                                                                                                                     |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get_settings`    | `{}`                                                                                                                        | `getEffectiveSettings()` (already redacts secret values to hints).                                                                                                                                                                                                                                                                               |
| `update_settings` | `input: Partial<UpdateSettingsInput>` validated by `updateSettingsSchema.pick(...)` over the **safe, non-secret** keys only | Enforce the same admin/whitelist rule as `PATCH /api/settings` (`NON_ADMIN_SEARCH_SETTING_KEYS` or `isSystemAdmin()`/hosted) → `FORBIDDEN` otherwise; then `applySettingsUpdates(input)` and return `getEffectiveSettings()`. Recommend extracting the `requireSystemAdminOrSearchSettings` predicate into a shared helper to avoid duplication. |
| `get_profile`     | `{ forceRefresh?: z.boolean().default(false) }`                                                                             | `getProfile(forceRefresh)`; on `forceRefresh` also `clearProfileCache()` first.                                                                                                                                                                                                                                                                  |

### Tool notes

- `get_profile` returns the user's own resume profile (PII). Acceptable because the token is the user's own credential; document this in the docs page.
- No tool performs deletion (jobs, notes, watchlist clear, tokens). `jobs_update_note`/`jobs_add_note` are the only note mutations.
- `pipeline_run` is the only tool with meaningful complexity; it reuses the same service calls as `api/routes/pipeline.ts` rather than HTTP loopback.

## 9. Logging / requestId / rate limiting

- **requestId**: the app-level `requestContextMiddleware` already sets `x-request-id` and `runWithRequestContext({ requestId })` for every request including `/mcp`. The handler logs with `route: "POST /mcp"` + `requestId` from `getRequestId()`; tool failures log `{ route, tool, requestId, error: sanitizeUnknown(...) }`. Do not log the raw token or token hash (redact via `sanitizeUnknown`; the `authorization` header is already excluded from structured logs by existing conventions).
- **No new rate-limit infra**: reuse the OJCP in-flight/concurrency pattern if needed (a `Map` cap on concurrent `pipeline_run` invocations). v1: rely on `runPipeline`'s existing single-run-per-tenant guard; note an optional per-token concurrency cap as a follow-up.

## 10. Docs Page

New `docs-site/docs/features/mcp-api-access.md` with frontmatter `id: mcp-api-access`, `title`, `description`, `sidebar_position` (next available in "Core Features"), and the 5-section structure:

1. **What it is** — a private, authenticated MCP endpoint at `POST /mcp` that lets your AI agent do what you do in the web UI (jobs, pipeline, tailoring, watchlist, settings/profile).
2. **Why it exists** — agent-driven workflows without sharing your web session; token-scoped, revocable, read+write only.
3. **How to use it** — Settings → "API & MCP" → create token → copy once → configure your agent (example `Authorization: Bearer jobops_…`; MCP server URL `<base>/mcp`). List the tool names.
4. **Common problems** — 401 (missing/revoked token), 403 (admin-only setting), "pipeline already running", "profile not configured".
5. **Related pages** — links to `/docs/next/features/settings`, `/docs/next/features/orchestrator`, `/docs/next/features/pipeline-run`.

Add `"features/mcp-api-access"` to the "Core Features" category in `docs-site/sidebars.ts`.

## 11. Implementation Plan (ordered milestones, each independently verifiable)

**M1 — Token storage (DB).** Add `mcpApiTokens` to `db/schema.ts` and the `CREATE TABLE IF NOT EXISTS` + index to `db/migrate.ts`. Verify: `npm --workspace orchestrator run test:run -- db/migrate` (or run migrate.test.ts) and `check:types`.

**M2 — Token repository + CRUD routes.** `mcp/tokens.ts` + `api/routes/mcp-tokens.ts` + register in `routes.ts`. Verify: unit tests in `mcp/tokens.test.ts` (hash/revoke/expiry/tenant-isolated list) + a route test proving `POST/GET/DELETE` behavior and 404 on foreign tenant tokens.

**M3 — Auth resolution + server skeleton.** `mcp/auth.ts`, `mcp/tools.ts`, `mcp/handlers.ts`, `mcp/index.ts`; mount in `app.ts` (`isPublicReadOnlyRoute` line + `app.all("/mcp", ...)` + manifest). Verify: a `server.test.ts` asserting (a) missing/invalid token → 401, (b) `tools/list` returns the full tool set, (c) `initialize` returns server info.

**M4 — Jobs + notes tools.** Implement the 9 job tools calling the verified repos/services. Verify: per-tool happy-path tests with a seeded token (`jobs_list` returns only the token tenant's jobs; `jobs_add_note`/`jobs_update_note` round-trip; `jobs_add_manual` creates a `manual` job).

**M5 — Pipeline tools.** `pipeline_status`, `pipeline_run`, `pipeline_cancel`. Verify: `pipeline_status` happy path; `pipeline_run` calls `runPipeline` (assert via the existing `@server/pipeline/index` vi.mock pattern in `test-utils.ts`) and returns `CONFLICT` when already running.

**M6 — Tailoring + watchlist + settings/profile tools.** `tailor_job`, `generate_job_pdf`, `watchlist_list_sources`, `watchlist_set_sources`, `get_settings`, `update_settings`, `get_profile`. Verify: each happy path; `watchlist_set_sources` is tenant-scoped; `update_settings` blocks admin-only keys for non-admin tokens.

**M7 — Settings UI + docs.** `ApiTokensSection.tsx`, `client/api` additions, `SettingsPage.tsx` nav hook; docs page + sidebar. Verify: `npm --workspace orchestrator run build:client` and a Docusaurus build (`docs-site` package) succeed.

**M8 — Full CI parity + cross-tenant regression.** Run the full list from AGENTS.md: biome, `check:types:shared`, orchestrator + 2 extractor typechecks, `build:client`, `test:run`. Add a `mcp/server.test.ts` case that two tokens in two tenants cannot see each other's jobs/settings/profile.

## 12. Tradeoffs

- **Opaque token + SHA-256 lookup vs JWT**: SHA-256 of a high-entropy random token enables DB-side revocation/expiry and per-token audit (`lastUsedAt`) with a simple indexed lookup; JWTs would require the `auth_sessions` table plus session checks and cannot be listed by name. Cost: one DB read per MCP request (acceptable, same order as JWT session verification).
- **Own auth inside the handler vs extending `createAuthGuard`**: extending the guard would couple opaque-token auth to the JWT flow and touch more of `app.ts`. A dedicated `mcp/auth.ts` keeps the fork diff minimal (one `isPublicReadOnlyRoute` line + one mount).
- **`/mcp` (top-level) vs `/api/mcp`**: top-level mirrors the `/ojcp/mcp` convention and gets `GET` passthrough for free; `/api/mcp` would need the same exemption anyway and reads confusingly against the JWT-protected `/api/mcp/tokens` CRUD.
- **Reuse services directly vs HTTP loopback**: direct service calls keep tenant context in-process (no re-serialization), match the repo conventions, and avoid auth double-hop. Cost: some route-level validation (e.g., watchlist source normalization, pipeline source validation) must be duplicated or extracted into shared helpers — extracted where nontrivial (watchlist normalization, settings admin predicate).

## 13. Risks & Mitigations

- **Token leakage via logs**: never log `authorization`, raw token, or hash; enforce via `sanitizeUnknown` + a test asserting the token string never appears in captured log/error output (mirror the OJCP "no search term in analytics" assertions).
- **Tenant cross-contamination**: all tool handlers run inside `runWithRequestContext(authContext)`; add an explicit cross-tenant regression test (M8). The pipeline/state maps key off `getPrivateDataScope().scopeKey`, which is set by the context.
- **`pipeline_run` background context loss**: the pipeline runs `runWithRequestContext({ pipelineRunId })` internally, and the route already fires it from a request context. Mirror the route's `runWithRequestContext({}, () => runPipeline(...))` so tenant stays attached for the async run.
- **Admin-only settings escalation**: `update_settings` must apply the same `isSystemAdmin`/hosted/whitelist gate as the route; test a non-admin token cannot set `llmApiKey`.
- **Settings UI exposing secrets**: tokens are the only secret; the list endpoint returns no raw/hash, and creation shows raw exactly once.
- **Migration ordering**: append (don't insert) into the `migrations` array so existing DBs apply the new table cleanly and re-runs are no-ops.

## 14. Verification Strategy

1. **Unit** (Vitest): `mcp/tokens.test.ts` — hash determinism, revoke, expiry, tenant-scoped `listApiTokens`.
2. **Integration** (`mcp/server.test.ts`, using `startServer` + a seeded token via `JOBOPS_TEST_AUTH_BYPASS=0`/`BASIC_AUTH_*`): auth 401 cases; `tools/list`; each tool's happy path asserting the underlying service/repo is called and tenant scoping holds; cross-tenant negative test.
3. **CI parity** (from AGENTS.md, run from repo root): biome ci, `check:types:shared`, orchestrator typecheck, 2 extractor typechecks, `build:client`, `test:run`.
4. **Manual smoke**: create a token in Settings, point an MCP client at `<base>/mcp` with `Authorization: Bearer jobops_…`, run `jobs_list` and `pipeline_status`.
