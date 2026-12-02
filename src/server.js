import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { registerOperations } from './operations.js';

function jsonResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function errorResult(error) {
  return {
    content: [{ type: 'text', text: error instanceof Error ? error.message : 'RadiusStack request failed' }],
    isError: true,
  };
}

const username = z.string().min(1).max(253).describe('RadiusStack username');
const optionalUserFields = {
  password: z.string().min(1).max(1024).optional().describe('Cleartext RADIUS password. It is sent only to RadiusStack and is never returned.'),
  profile: z.string().min(1).max(128).optional().describe('Optional RadiusStack profile name.'),
  planId: z.number().int().positive().optional().describe('Optional RadiusStack plan ID.'),
  disabled: z.boolean().optional().describe('Whether RadiusStack should reject authentication for this user.'),
  staticIp: z.ipv4().optional().describe('Optional static IPv4 address.'),
  totpEnabled: z.boolean().optional().describe('Whether to enable RadiusStack TOTP for this user.'),
};

export function createRadiusStackMcpServer(client) {
  if (!client) throw new Error('A RadiusStack API client is required');
  const server = new McpServer({ name: 'radiusstack-mcp', version: '0.3.0' });

  server.registerTool('radiusstack_get_live_stats', {
    title: 'Get RadiusStack live statistics',
    description: 'Read current RadiusStack live statistics. Requires reports read permission.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }, async () => {
    try { return jsonResult(await client.liveStats()); } catch (error) { return errorResult(error); }
  });

  server.registerTool('radiusstack_list_users', {
    title: 'List RadiusStack users',
    description: 'List RadiusStack users. Password fields are removed before results are returned.',
    inputSchema: {
      search: z.string().max(100).optional().describe('Optional username, profile, plan, or password search text.'),
      page: z.number().int().positive().optional().describe('Page number, starting at 1.'),
      pageSize: z.union([z.literal(25), z.literal(50), z.literal(100)]).optional().describe('Users per page.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }, async (args) => {
    try { return jsonResult(await client.listUsers(args)); } catch (error) { return errorResult(error); }
  });

  server.registerTool('radiusstack_get_user_stats', {
    title: 'Get RadiusStack user statistics',
    description: 'Read usage and authentication statistics for one RadiusStack user.',
    inputSchema: { username },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }, async ({ username: user }) => {
    try { return jsonResult(await client.userStats(user)); } catch (error) { return errorResult(error); }
  });

  server.registerTool('radiusstack_create_user', {
    title: 'Create RadiusStack user',
    description: 'Create a RADIUS user. This changes RadiusStack. Confirm the requested username and settings before calling.',
    inputSchema: { username, password: optionalUserFields.password.unwrap(), profile: optionalUserFields.profile, planId: optionalUserFields.planId, disabled: optionalUserFields.disabled, staticIp: optionalUserFields.staticIp, totpEnabled: optionalUserFields.totpEnabled },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  }, async (args) => {
    try { return jsonResult(await client.createUser(args)); } catch (error) { return errorResult(error); }
  });

  server.registerTool('radiusstack_update_user', {
    title: 'Update RadiusStack user',
    description: 'Update selected RadiusStack user settings. This changes RadiusStack. Confirm changes before calling.',
    inputSchema: { username, ...optionalUserFields },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  }, async ({ username: user, ...changes }) => {
    try { return jsonResult(await client.updateUser(user, changes)); } catch (error) { return errorResult(error); }
  });

  registerOperations(server, client, jsonResult, errorResult);
  return server;
}
