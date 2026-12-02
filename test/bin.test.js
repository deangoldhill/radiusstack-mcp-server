import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const binPath = fileURLToPath(new URL('../bin/radiusstack-mcp.js', import.meta.url));

test('MCP executable has an execute permission bit for npm bin linking', () => {
  const mode = statSync(binPath).mode;
  assert.notEqual(mode & 0o111, 0, 'bin/radiusstack-mcp.js must be executable');
});

test('the stdio executable discovers tools and scopes real HTTP calls using RADIUSSTACK_TENANT_ID', async t => {
  const requests = [];
  const api = createServer((req, res) => {
    requests.push([req.url, req.headers['x-tenant-id'], req.headers['x-api-key']]);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/api/auth/context'
      ? { multiTenantEnabled: true, tenants: [{ id: 42 }] } : ['staff']));
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => api.close(resolve)));
  const cli = new Client({ name: 'stdio-test', version: '1.0.0' });
  t.after(() => cli.close());
  await cli.connect(new StdioClientTransport({ command: process.execPath, args: [binPath], env: {
    RADIUSSTACK_URL: `http://127.0.0.1:${api.address().port}`, RADIUSSTACK_TENANT_ID: '42', RADIUSSTACK_API_KEY: 'test-key',
  } }));
  const { tools } = await cli.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'create_nas', 'create_plan', 'create_profile', 'create_user', 'delete_nas', 'delete_plan', 'delete_profile',
    'get_live_stats', 'get_plan', 'get_profile', 'get_user_stats', 'list_active_sessions',
    'list_audit_logs', 'list_auth_failures', 'list_nas', 'list_plans', 'list_profiles', 'list_users',
    'reset_user_allowance', 'set_user_disabled', 'set_user_plan', 'set_user_profile',
    'update_nas', 'update_plan', 'update_profile', 'update_user',
  ].map(name => `radiusstack_${name}`));
  const result = await cli.callTool({ name: 'radiusstack_list_profiles', arguments: {} });
  assert.deepEqual(JSON.parse(result.content[0].text), ['staff']);
  assert.deepEqual(requests, [['/api/auth/context', '42', 'test-key'], ['/api/profiles?limit=100', '42', 'test-key']]);
});
