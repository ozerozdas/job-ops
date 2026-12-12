# PROGRESS

- M1 token storage (schema+migration): DONE. migrate.test.ts 9/9 pass, check:types pass (Node 24.13).
- M2 token repo + CRUD routes: DONE. mcp/tokens.test.ts (4) + mcp-tokens route test (4) pass, check:types pass.
- M3 auth + /mcp server skeleton: DONE. server.test.ts 4/4, check:types pass.
- M4 jobs + notes tools: DONE. tools-jobs.test.ts 11/11 (9 tool happy paths + cross-tenant isolation), full mcp suite 18/18, check:types pass, biome ci clean. Deviations: note tools verify the parent job exists (same as routes); catalog text for jobs_get/closed_at corrected to match behavior; biome import ordering fixed in M3 files.
