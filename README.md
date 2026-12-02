# RadiusStack MCP Server

A stdio [Model Context Protocol](https://modelcontextprotocol.io/) server for safe, targeted RadiusStack operations.

## Tools

| Tool | RadiusStack permission | Purpose |
|---|---|---|
| `radiusstack_get_live_stats` | reports read-only | Current live statistics |
| `radiusstack_list_users` | users read-only | Paginated users, with passwords redacted |
| `radiusstack_get_user_stats` | users read-only | Usage/authentication statistics for one user |
| `radiusstack_create_user` | users read-write | Create one RADIUS user |
| `radiusstack_update_user` | users read-write | Change selected user properties, including disabled state |
| `radiusstack_list_nas` | nas read-only | NAS inventory, without shared secrets |
| `radiusstack_list_active_sessions` | reports read-only | Active accounting sessions, optionally filtered by username or NAS IP |
| `radiusstack_list_auth_failures` | reports read-only | Recent Access-Reject events, without attempted passwords |
| `radiusstack_list_profiles` | users read-only | RADIUS profile (group) names |
| `radiusstack_list_plans` | plans read-only | Plan IDs, names, limits and reset policies |
| `radiusstack_list_audit_logs` | admins read-only | Administrative audit events, filterable by result and date, without raw details |
| `radiusstack_create_nas` | nas read-write | Add a NAS with a single IPv4 address and shared secret |
| `radiusstack_update_nas` | nas read-write | Edit basic NAS fields or rotate its shared secret; preserve advanced settings |
| `radiusstack_delete_nas` | nas read-write | Delete the NAS matching both its ID and current IPv4 address |
| `radiusstack_set_user_disabled` | users read-write | Disable or re-enable authentication without deleting the account or disconnecting active sessions |
| `radiusstack_reset_user_allowance` | users read-write | Reset one assigned plan’s usage baseline without purging accounting history |
| `radiusstack_get_plan` | plans read-only | View plan settings and assignment count by ID |
| `radiusstack_create_plan`, `radiusstack_update_plan`, `radiusstack_delete_plan` | plans read-write | Manage data/time limits, reset policy and auto-disconnect on depletion |
| `radiusstack_get_profile` | users read-only | View profile rules, settings and assignment count by name |
| `radiusstack_create_profile`, `radiusstack_update_profile`, `radiusstack_delete_profile` | users read-write | Manage NAS IP restrictions, VLAN, installed reply attributes and downstream routing |
| `radiusstack_set_user_plan` | users read-write; plans read-only when assigning | Set `planId` to a plan ID, or `null` to unassign |
| `radiusstack_set_user_profile` | users read-write | Set `profile` to a profile name, or `null` to unassign |

The server does **not** proxy arbitrary API routes, return user passwords or NAS secrets through inventory tools, manage API keys, control HA, expose direct restart controls, operate certificates, or delete users.

## Install and configure

The server is published on npm as [`@radiusstack/mcp-server`](https://www.npmjs.com/package/@radiusstack/mcp-server). Install Node.js 20 or later on the machine running your MCP client. No repository checkout or separate package install is required.

Create a dedicated RadiusStack API administrator/key with only the permissions in the table needed for your tools. Use a tenant administrator, not a platform administrator key. If multi-tenancy is enabled, set `RADIUSSTACK_TENANT_ID` to a numeric tenant ID assigned to that administrator. The new operations reject Global and unassigned tenant IDs. For a single-tenant installation, omit `RADIUSSTACK_TENANT_ID`.

### Claude Desktop

Add this to your Claude Desktop MCP configuration:

```json
{
  "mcpServers": {
    "radiusstack": {
      "command": "npx",
      "args": ["-y", "@radiusstack/mcp-server"],
      "env": {
        "RADIUSSTACK_URL": "https://radius.example.com",
        "RADIUSSTACK_API_KEY": "replace-with-dedicated-least-privilege-key",
        "RADIUSSTACK_TENANT_ID": "42"
      }
    }
  }
}
```

### Other MCP clients

Select **stdio** as the transport. Set the command to `npx`, the arguments to `-y` and `@radiusstack/mcp-server`, and the environment variables as shown above. Use HTTPS, especially when sending API keys or shared secrets.

### Operational notes

- Plan/profile writes require `confirm: true`. Deleting an assigned plan/profile also requires `removeAssignments: true`. Deleting a plan removes its assignments and usage baselines, not accounting history.
- Assigning a different plan starts a new usage baseline; reapplying the same plan is a no-op. These assignment tools target user accounts, not MAC device records.
- Profile edits preserve omitted settings. An explicit `null` clears VLAN or downstream routing; an empty list clears NAS IPs or reply attributes. A profile with custom checks or operators that the RadiusStack save API cannot preserve is view-only in the MCP client. Edit those rules directly in RadiusStack.
- New write tools require `confirm: true`; configure the MCP client to ask for confirmation before supplying it. NAS edit and delete also require `expectedNasIp` to match the address shown by `radiusstack_list_nas`.
- NAS changes can restart the RADIUS service through RadiusStack. If a write errors, check RadiusStack before retrying: the database change may already have been saved. NAS editing requires a RadiusStack API that returns the existing RadSec, downstream and CoA/PoD settings; the tool refuses to reset settings it cannot preserve.
- A NAS shared secret is a write-tool input. It is omitted from tool results, but the MCP client may retain arguments in chat history or logs. Use only a trusted client for secret changes.

## Development

```bash
npm install
npm test
RADIUSSTACK_URL=https://radius.example.com RADIUSSTACK_API_KEY=... npm start
```

## Publishing

Publish each version once. Either run `npm login` and `npm publish /path/to/reviewed-package.tgz --access public`, **or** push a `v*` tag for the GitHub Action to publish using `NPM_TOKEN`. Do not do both for the same version. Check the uploaded package with `npm view @radiusstack/mcp-server version` and `npx -y @radiusstack/mcp-server --help`.

## Security notes

- API keys are supplied only through environment variables and are never logged or returned.
- `radiusstack_list_users` strips the RadiusStack API's password field before emitting tool output.
- The MCP tools are intentionally allowlisted and expose no generic request or command-execution capability.
- MCP clients should require user confirmation for mutations. The creation and update tools are marked as non-read-only.

## License

MIT
