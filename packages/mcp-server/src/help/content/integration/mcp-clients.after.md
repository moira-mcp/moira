### Custom Client

For custom MCP client implementations, use the MCP SDK with URL: `{MCP_URL}`

## Available Tools

Use `workflow` with `action: "list"`, then `execution` with `prepare`, `execute` and repeated `step` actions. The same `execution` group handles inspecting or
resuming executions and `help` for runtime documentation. The
[MCP tools reference](/docs/reference/tools/) is the source for the complete current
catalog, exact input schemas, actions, and examples.

## Authentication

Moira supports two authentication methods:

### OAuth 2.1 (Default)

1. Client connects to the MCP endpoint.
2. Server requests authentication.
3. Client opens the OAuth flow in a browser.
4. User authenticates with Moira.
5. Client receives an access token.
6. Subsequent requests include that token.

:::note
OAuth token refresh is handled automatically and preserves the catalog state accepted by the
previous access token. Catalog refresh after a server contract change is a separate MCP
initialization step described below. If the credential expires, re-authentication may be required.
:::

### API Tokens

For MCP clients that do not support OAuth (custom scripts, CI/CD pipelines, headless environments), use API tokens:

1. Log in to Moira web UI.
2. Open **Settings → Apps & tokens → API tokens**.
3. Choose **Create Token**, then enter its name and expiration.
4. Copy the token, shown once and starting with `moira_`.
5. Configure the client with Bearer authorization; keep the token out of committed files and logs.

Use the selected client's token example above. JSON, YAML and TOML clients store authorization
differently; do not copy another client's format. For a custom SDK client, configure
`Authorization: Bearer moira_...` on its HTTP transport to `{MCP_URL}`.

:::tip
API tokens skip the OAuth flow entirely. Use the configured endpoint `{MCP_URL}` and preserve
other server entries when merging a token alternative. An already working connection needs no
new token or login.
:::

## Identify the server build

Open **Settings** and scroll to **Moira server** at the bottom of any tab.
Use **Refresh server version** to check again after an update. If the request
fails, any details still visible are from the last successful check. Choose **Retry**
before reporting them. If the release is unknown, report the package version
separately and include any **Modified sources** warning.

After connecting, check `serverInfo.version` and `serverInfo.description` in the
`initialize` response. The description includes the release, application commit and
build time in UTC when available. A modified build is marked `modified`.
If the release is unknown, the version can be the package version or `0.0.0`.

For a bug report, replace `/mcp` in the server URL with `/api/version` and keep
the same protocol, host and port. Open that address in a browser. Compare
`data.commit` and `data.buildTime` before and after an update. Two builds can have the
same version. The tool catalog revision controls when clients need to reconnect.

## Static Catalog Refresh

Tool descriptions and schemas are a static catalog shipped with the Moira server. A client accepts
that catalog during the MCP `initialize` handshake. This applies to both OAuth access tokens and API
tokens.

When the catalog changes, an ordinary request made with a credential that has not initialized the
current catalog returns HTTP 426 with `upgrade_required`. Reconnect or reinitialize the MCP server
with the same credential. A successful initialize refreshes the catalog for that credential; it
does not require a new API token. OAuth access tokens may rotate independently during automatic
refresh without losing their current, stale, or uninitialized catalog state.

If your client lacks `execution` action `acknowledge-guidance`, reconnect with the same valid
credential, run `initialize` and reload `tools/list`. Update any client that still uses a fixed
older schema. Read `current_step` on the original run. Reconnecting alone cannot clear
`GUIDANCE_UPDATE_REQUIRED`. [Refresh the guides and acknowledge the version](/docs/integration/agent-guide/#workflow-version-changes)
before submitting a new step.

Clients may first probe `server/discover`. An authenticated discovery request reaches the SDK
before catalog acceptance. Moira's legacy SDK returns an unsupported-method or unsupported-version
response so compatible clients can fall back to `initialize`; discovery itself does not accept
the catalog or enable tool calls. This does not advertise support for the 2026 stateless protocol.

:::note
Authentication and account checks run before catalog refresh. A revoked or expired credential, or
an account that cannot access MCP, still receives its normal authentication or access error.
:::

## Tool Call Examples

### List Workflows

```json
{
  "method": "tools/call",
  "params": {
    "name": "workflow",
    "arguments": { "action": "list" }
  }
}
```

### Prepare Workflow Start

```json
{
  "method": "tools/call",
  "params": {
    "name": "execution",
    "arguments": {
      "action": "prepare",
      "workflowId": "moira/software-development-flow",
      "parentExecutionId": "none"
    }
  }
}
```

Preparation returns a `startAttemptId` without creating an execution. Execute it in a second call:

```json
{
  "method": "tools/call",
  "params": {
    "name": "execution",
    "arguments": {
      "action": "execute",
      "startAttemptId": "start-attempt-current"
    }
  }
}
```

### Execute Step

```json
{
  "method": "tools/call",
  "params": {
    "name": "execution",
    "arguments": {
      "action": "step",
      "processId": "abc-123",
      "attemptId": "attempt-current",
      "input": {
        "result": "Task completed successfully",
        "details": { "files": ["main.ts", "utils.ts"] }
      }
    }
  }
}
```

## Error Handling

Common error responses:

| Error                               | Cause                            | Solution                                                   |
| ----------------------------------- | -------------------------------- | ---------------------------------------------------------- |
| `UNAUTHORIZED`                      | Invalid/expired token            | Re-authenticate                                            |
| `NOT_FOUND`                         | Invalid workflow/process ID      | Verify IDs                                                 |
| `FORBIDDEN`                         | No access to resource            | Check permissions                                          |
| `upgrade_required`                  | MCP catalog must be refreshed    | Reconnect using the same credential                        |
| `VALIDATION_ERROR`                  | Invalid input                    | Check input schema                                         |
| `GUIDANCE_UPDATE_REQUIRED`          | Workflow version changed         | Update guides, then use `acknowledge-guidance`             |
| `ATTEMPT_PROCESSING`                | Duplicate still executing        | Repeat the complete original request unchanged             |
| `ATTEMPT_STALE`                     | Run or workflow changed          | Read `current_step` and check the current task and intent  |
| `ATTEMPT_CONFLICT`                  | Attempt bound to another request | Discard the rejected request and read `current_step`       |
| `ATTEMPT_INVALID_OR_EXPIRED` (step) | Attempt is unavailable           | Read `current_step`; discard attempt                       |
| `ATTEMPT_OUTCOME_UNKNOWN`           | Result is unconfirmed            | Read `current_step`; follow the conditional retry guidance |

On [`ATTEMPT_STALE`](/docs/integration/troubleshooting/#attempt_stale), read `current_step`.
If required, refresh and acknowledge the guides, then read it again. Use only the returned Step
attempt ID, even if unchanged. Follow the current schema. Never apply an old answer to a new step or overwrite a
user's newer answer. On `CURRENT_PRESENTATION_STALE`, call `diagnose` without resubmitting.

If `current_step` offers retry of an unknown step and you have the original request, submit it once with
the same IDs and input. Moira refuses unless safety is proven. Do not retry after that refusal,
guess the original answer, or repeat a start with an unknown outcome.

## Self-Hosted Setup

For self-hosted Moira:

1. Deploy Moira server
2. Configure MCP endpoint URL
3. Set up authentication and account access
4. Update client configuration with your endpoint

## Troubleshooting

### Connection Timeout

- Check network connectivity
- Verify endpoint URL
- Ensure SSE is not blocked by firewall

### Tools Not Appearing

- Reconnect the Moira MCP server so the client runs `initialize` again
- Keep the existing OAuth or API-token credential unless it is invalid or expired
- Check the selected client's configuration format and diagnostics in its official guide above
- Check client logs for errors

### Authentication Loop

- Check the selected server URL, account and client status before changing credentials
- Distinguish authentication refusal from HTTP 426: the latter requires initialization with the same credential
- Inspect client diagnostics and the official OAuth instructions, including redirect requirements
- Reauthenticate only when the existing credential is invalid or expired and refresh cannot recover it; do not clear unrelated connections

## Related

- [Claude Code](/docs/integration/claude-code/) - Claude Code specific setup
- [Quick Start](/docs/getting-started/quickstart/) - General getting started
