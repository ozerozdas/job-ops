---

id: mcp-api-access
title: Personal MCP Server
description: Connect an AI agent to your JobOps workspace through an authenticated MCP endpoint using personal API tokens.
sidebar_position: 15
---

## What it is

JobOps runs a private [Model Context Protocol](https://modelcontextprotocol.io/) server for your workspace. An MCP-capable client connects to `POST /mcp` over Streamable HTTP and calls JobOps tools on your behalf: jobs and notes, pipeline runs, tailoring and PDFs, watchlist sources, and settings or profile data.

The endpoint is stateless. Every request is a complete JSON-RPC call, so there is no session to keep alive between calls. Authentication uses a personal bearer token (`Authorization: Bearer jobops_...`), not the browser session you use in the web app.

The server also publishes a public manifest at `GET /.well-known/jobops-mcp.json`. It reports the workspace endpoint, the tool names, and that bearer auth is required.

### Tools

Jobs and notes:

- `jobs_list` lists the workspace's jobs with an optional status filter and pagination.
- `jobs_get` fetches one job with its PDF status and metadata.
- `jobs_update_status` changes a job's pipeline status.
- `jobs_set_outcome` sets or clears a job's application outcome and closed date.
- `jobs_record_stage` records an application-stage transition, or a no-change check-in.
- `jobs_add_manual` creates a job manually, optionally starting tailoring.
- `jobs_list_notes` lists the notes attached to a job.
- `jobs_add_note` adds a note to a job.
- `jobs_update_note` updates an existing job note.

Pipeline:

- `pipeline_status` reports the current pipeline run status and progress.
- `pipeline_run` starts a pipeline run with the given search configuration.
- `pipeline_cancel` requests cancellation of the running pipeline.

Tailoring and CV:

- `tailor_job` generates or refreshes a job's tailored resume content.
- `generate_job_pdf` generates the final tailored PDF for a job.

Watchlist:

- `watchlist_list_sources` lists the watchlist sources selected for the workspace.
- `watchlist_set_sources` replaces the workspace's watchlist source selection.

Settings and profile:

- `get_settings` reads the effective workspace settings with secret values redacted.
- `update_settings` updates non-secret workspace settings. Admin-only keys stay admin-only.
- `get_profile` reads the workspace owner's resume profile used for tailoring.

There are no delete tools. MCP cannot delete jobs, notes, watchlist sources, or tokens.

## Why it exists

The MCP server lets an agent work with the same jobs, pipeline, and resume data you see in the app, without sharing your login or driving the web UI.

Each token is scoped to the workspace where it was created and acts as the user who created it. It can read workspace data, including your resume profile through `get_profile`, and can change non-secret settings. Treat a token like a password.

Token management is built for revocation:

- The full token is shown once, at creation. Only a SHA-256 hash is stored, and the token list shows a short `jobops_<prefix>` hint instead.
- Revoking a token takes effect on the next request; the agent loses access immediately.
- The list shows when a token was created, last used, and revoked, so stale agent credentials are easy to find.

## How to use it

1. Open **Settings → API & MCP**.
2. Enter a token name (1 to 80 characters), for example `Claude Desktop`, and click **Create token**. Version 1 has no expiry option; a token stays valid until you revoke it.
3. Copy the token now. JobOps shows it only once and cannot recover it later.
4. Add the endpoint and token to your MCP client's configuration.
5. Ask the client to list tools, then call the ones you need.

Later, return to **Settings → API & MCP** to review tokens, their last-used time, and to revoke any you no longer trust. The page shows revoked tokens with a **Revoked** badge.

### Client configuration

Use the Streamable HTTP transport and point the client at your JobOps backend:

- Local default: `http://localhost:3001/mcp`
- Deployed: `https://your-jobops-host/mcp`

Most MCP clients accept a URL plus headers:

```json
{
  "mcpServers": {
    "jobops": {
      "url": "https://your-jobops-host/mcp",
      "headers": {
        "Authorization": "Bearer jobops_your-token-here"
      }
    }
  }
}
```

The `jobops_` prefix is part of the token. Do not add a second one.

### Verify with curl

These requests exercise the endpoint without an MCP client. Results are JSON, and tool results carry a JSON string in the `content` array.

Initialize the connection:

```bash
export JOBOPS_URL="http://localhost:3001"
export JOBOPS_MCP_TOKEN="jobops_your-token-here"

curl -sS "$JOBOPS_URL/mcp" \
  -H "Authorization: Bearer $JOBOPS_MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-11-25",
      "capabilities": {},
      "clientInfo": { "name": "curl", "version": "1.0.0" }
    }
  }'
```

List the tools:

```bash
curl -sS "$JOBOPS_URL/mcp" \
  -H "Authorization: Bearer $JOBOPS_MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc": "2.0", "id": 2, "method": "tools/list"}'
```

Call a tool:

```bash
curl -sS "$JOBOPS_URL/mcp" \
  -H "Authorization: Bearer $JOBOPS_MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 3,
    "method": "tools/call",
    "params": {
      "name": "jobs_list",
      "arguments": { "status": "ready", "limit": 5 }
    }
  }'
```

Defaults and constraints:

- `jobs_list` returns 50 jobs by default and accepts a `limit` from 1 to 200 with an `offset`.
- Job statuses are `discovered`, `processing`, `ready`, `applied`, `in_progress`, `skipped`, and `expired`.
- `pipeline_run` returns `Search started` for the first run. A second run while one is active fails with a conflict error.
- `update_settings` applies the same admin and hosted rules as the Settings page. Admin-only values, such as LLM secrets, are rejected for non-admin tokens outside hosted mode.
- In the public demo, pipeline runs, tailoring, and PDF generation are simulated, and settings updates are rejected.

## Common problems

### The client gets 401 Unauthorized

The `Authorization` header is missing, malformed, or does not carry a valid personal token. Check that:

- the header is exactly `Authorization: Bearer jobops_...`, including the `jobops_` prefix;
- the token was not revoked, and the user who owns it is still active;
- the token was created in the workspace the request reaches. A user who moved to another workspace must create a new token there;
- you are not sending the web app's session token. Only personal MCP tokens authenticate this endpoint.

The 401 response includes `WWW-Authenticate: Bearer realm="jobops-mcp"`.

If the token itself was lost, it cannot be recovered. Create a new token and update the client configuration.

### GET /mcp returns 405 Method Not Allowed

The endpoint accepts only `POST`. The response carries `Allow: POST`.

Point the client at the workspace MCP URL, for example `https://your-jobops-host/mcp`, and make sure it is configured for Streamable HTTP. A browser tab or a plain `GET` health check will always get this response.

### A revoked token still appears in the token list

That is expected. Revoked tokens stay listed with a **Revoked** badge so you can audit which agent credentials existed. The badge is informational only; the token no longer authenticates, and revocation cannot be undone. Create a new token for that agent.

### update_settings returns 403 Forbidden

The tool follows the same permission rules as **Settings** in the web app:

- Outside hosted mode, non-admin tokens can change only search settings such as search terms, workplace types, locations, and per-source job limits.
- Admin-only values, including provider credentials and other secrets, remain admin-only.
- Hosted deployments apply their own managed LLM gates through the same update path.
- The public demo rejects all settings updates.

Use a token created by a system admin, or change the value in the web UI, if the agent does not need it.

## Related pages

- [Settings](/docs/next/features/settings)
- [Orchestrator](/docs/next/features/orchestrator)
- [Pipeline run](/docs/next/features/pipeline-run)
- [Watchlist](/docs/next/features/watchlist)
- [OJCP and MCP](/docs/next/features/ojcp)
