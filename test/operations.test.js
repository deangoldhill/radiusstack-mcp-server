import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { RadiusStackClient } from '../src/client.js';
import { createRadiusStackMcpServer } from '../src/server.js';

async function connect(t, routes, { tenantId = '12', context = { multiTenantEnabled: true, tenants: [{ id: 12 }] } } = {}) {
  const calls = [];
  const api = new RadiusStackClient({ baseUrl: 'https://radius.example', apiKey: 'test-key', tenantId,
    fetchImpl: async (url, options) => {
      const parsed = new URL(url);
      const body = options.body && JSON.parse(options.body);
      const key = `${options.method} ${parsed.pathname}`;
      calls.push({ key, query: Object.fromEntries(parsed.searchParams), body, tenant: options.headers['X-Tenant-ID'], redirect: options.redirect });
      if (key === 'GET /api/auth/context') return Response.json(context);
      const route = routes[key];
      return typeof route === 'function' ? route(body) : route === undefined
        ? Response.json({ error: 'not found' }, { status: 404 }) : Response.json(route);
    },
  });
  const server = createRadiusStackMcpServer(api);
  const client = new Client({ name: 'operations-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, calls, call: (name, args = {}) => client.callTool({ name: `radiusstack_${name}`, arguments: args }) };
}

function result(response) {
  assert.equal(response.isError, undefined, response.content[0].text);
  return JSON.parse(response.content[0].text);
}

const authPage = { items: [{ id: 1, tenant_id: 12, username: 'alice', pass: 'attempted-password', reply: 'Access-Reject', replymessage: 'untrusted-text' }], total: 51, page: 2, pageSize: 25, totalPages: 3 };

test('recent authentication failures are paginated, tenant-scoped and never return attempted passwords', async t => {
  const { call, calls, client } = await connect(t, { 'GET /api/logs/auth': authPage });
  const { tools } = await client.listTools();
  assert.equal(tools.find(tool => tool.name === 'radiusstack_list_auth_failures')?.annotations?.readOnlyHint, true);
  assert.deepEqual(result(await call('list_auth_failures', { page: 2, username: 'alice', nasIp: '192.0.2.2' })), {
    ...authPage, items: [{ id: 1, tenant_id: 12, username: 'alice', reply: 'Access-Reject' }],
  });
  assert.deepEqual(calls.map(({ key, tenant }) => [key, tenant]), [['GET /api/auth/context', '12'], ['GET /api/logs/auth', '12']]);
  assert.deepEqual(calls[1].query, { page: '2', page_size: '25', username: 'alice', nasip: '192.0.2.2', reply: 'Access-Reject' });
  assert.equal(calls[1].redirect, 'error');
});

test('new operations fail closed without an authorized numeric tenant in multi-tenant mode', async t => {
  const { call, calls } = await connect(t, { 'GET /api/logs/auth': authPage }, { tenantId: 'global' });
  const response = await call('list_auth_failures');
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /RADIUSSTACK_TENANT_ID/);
  assert.deepEqual(calls.map(c => c.key), ['GET /api/auth/context']);
});

test('paged reports reject upstream results containing a different tenant', async t => {
  const { call } = await connect(t, { 'GET /api/logs/auth': { ...authPage, items: [{ ...authPage.items[0], tenant_id: 99 }] } });
  const response = await call('list_auth_failures');
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /outside the configured tenant/);
});

test('active sessions and audit logs preserve pagination but expose only operational fields', async t => {
  const page = items => ({ items, total: 1, page: 1, pageSize: 25, totalPages: 1 });
  const session = { radacctid: 4, tenant_id: 12, username: 'alice', framedipaddress: '192.0.2.3' };
  const event = { id: 9, tenant_id: 12, admin_username: 'ops', action: 'Updated user', result: 'success' };
  const { call, calls } = await connect(t, {
    'GET /api/sessions/active': page([{ ...session, connectinfo_start: 'opaque content' }]),
    'GET /api/audit': page([{ ...event, details: 'sensitive payload' }]),
  });
  assert.deepEqual(result(await call('list_active_sessions', { nasIp: '192.0.2.2' })), page([session]));
  assert.deepEqual(result(await call('list_audit_logs', { result: 'success', startDate: '2026-11-01' })), page([event]));
  assert.deepEqual(calls[1].query, { page: '1', page_size: '25', nasip: '192.0.2.2' });
  assert.deepEqual(calls[3].query, { page: '1', page_size: '25', result: 'success', start_date: '2026-11-01 00:00:00' });
});

test('NAS inventory, profile lookup and plan lookup use only the authorized tenant', async t => {
  const nas = { id: 7, nasname: '192.0.2.2', shortname: 'edge', tenant_id: 12 };
  const plan = { id: 9, name: 'Standard', tenant_id: 12, data_limit_mb: 1024 };
  const { call, calls } = await connect(t, {
    'GET /api/nas': [{ ...nas, secret: 'shared-secret', community: 'private' }],
    'GET /api/profiles': ['staff'],
    'GET /api/plans': [plan],
  });
  assert.deepEqual(result(await call('list_nas')), { items: [nas], total: 1, page: 1, pageSize: 25, totalPages: 1 });
  assert.deepEqual(result(await call('list_profiles', { limit: 10 })), ['staff']);
  assert.deepEqual(result(await call('list_plans')), [plan]);
  assert.deepEqual(calls.filter(c => c.key !== 'GET /api/auth/context').map(c => [c.key, c.tenant, c.query]), [
    ['GET /api/nas', '12', {}], ['GET /api/profiles', '12', { limit: '10' }], ['GET /api/plans', '12', { limit: '100' }],
  ]);
});

test('NAS create, edit and delete use scoped routes and editing keeps advanced settings and the existing secret', async t => {
  const advanced = { radsec_enabled: 1, downstream_destination_id: 10, downstream_mode: 'duplicate', downstream_validate_response: 1 };
  const custom = { coa_attributes: ['User-Name', 'NAS-Identifier'], pod_attributes: ['User-Name', 'NAS-Identifier'] };
  const nas = { id: 7, tenant_id: 12, nasname: '192.0.2.2', shortname: 'edge', type: 'other', description: null,
    ...advanced, dynamic_auth_attributes: JSON.stringify(custom), secret: 'old-secret' };
  const accepted = { success: true, radius_reloaded: true };
  const { call, calls, client } = await connect(t, {
    'GET /api/nas': [nas], 'POST /api/nas': { ...accepted, secret: 'new-secret' },
    'PUT /api/nas/7': accepted, 'DELETE /api/nas/7': accepted,
  });
  assert.deepEqual(result(await call('create_nas', { nasIp: '192.0.2.3', shortName: 'new', sharedSecret: 'new-secret', confirm: true })), accepted);
  assert.deepEqual(result(await call('update_nas', { id: 7, expectedNasIp: '192.0.2.2', shortName: 'renamed', confirm: true })), accepted);
  assert.deepEqual(result(await call('delete_nas', { id: 7, expectedNasIp: '192.0.2.2', confirm: true })), accepted);
  const writes = calls.filter(c => !c.key.startsWith('GET'));
  assert.deepEqual(writes.map(c => [c.key, c.tenant]), [['POST /api/nas', '12'], ['PUT /api/nas/7', '12'], ['DELETE /api/nas/7', '12']]);
  assert.deepEqual(writes[0].body, { nasname: '192.0.2.3', shortname: 'new', secret: 'new-secret', type: 'other', description: 'RADIUS Client' });
  assert.deepEqual(writes[1].body, { nasname: '192.0.2.2', shortname: 'renamed', type: 'other', description: null,
    ...advanced, radsec_enabled: true, downstream_validate_response: true, dynamic_auth_attributes: custom });
  assert.equal(writes[2].body, undefined);
  assert.equal((await client.listTools()).tools.find(tool => tool.name === 'radiusstack_delete_nas').annotations.destructiveHint, true);
});

test('NAS writes reject missing confirmation, mismatched ID/address, or incompatible update data', async t => {
  const { call, calls } = await connect(t, { 'GET /api/nas': [{ id: 7, tenant_id: 12, nasname: '192.0.2.2' }] });
  assert.equal((await call('delete_nas', { id: 7, expectedNasIp: '192.0.2.2' })).isError, true);
  assert.match((await call('delete_nas', { id: 7, expectedNasIp: '192.0.2.9', confirm: true })).content[0].text, /No NAS matches/);
  assert.match((await call('update_nas', { id: 7, expectedNasIp: '192.0.2.2', shortName: 'new', confirm: true })).content[0].text, /cannot safely preserve/);
  assert.ok(calls.every(c => c.key.startsWith('GET')));
});

test('NAS failures do not echo API errors containing a shared secret', async t => {
  const { call } = await connect(t, {
    'GET /api/nas': [],
    'POST /api/nas': () => Response.json({ error: 'SQL error: new-secret' }, { status: 500 }),
  });
  const response = await call('create_nas', { nasIp: '192.0.2.3', shortName: 'new', sharedSecret: 'new-secret', confirm: true });
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /500/);
  assert.doesNotMatch(response.content[0].text, /new-secret/);
});

test('disable and re-enable only change disabled status, and allowance reset uses the existing plan operation', async t => {
  const { call, calls } = await connect(t, {
    'PUT /api/users/alice%40example.org': { success: true, enrollment: { code: 'private' } },
    'POST /api/users/alice%40example.org/reset-plan': { success: true },
  });
  const user = { username: 'alice@example.org', confirm: true };
  assert.deepEqual(result(await call('set_user_disabled', { ...user, disabled: true })), { success: true });
  assert.deepEqual(result(await call('set_user_disabled', { ...user, disabled: false })), { success: true });
  assert.deepEqual(result(await call('reset_user_allowance', user)), { success: true });
  assert.deepEqual(calls.filter(c => !c.key.startsWith('GET')).map(c => [c.key, c.body, c.tenant]), [
    ['PUT /api/users/alice%40example.org', { disabled: true }, '12'],
    ['PUT /api/users/alice%40example.org', { disabled: false }, '12'],
    ['POST /api/users/alice%40example.org/reset-plan', undefined, '12'],
  ]);
});

test('user mutations reject invalid targets or unauthorized tenant scope before sending writes', async t => {
  const { call, calls } = await connect(t, {}, { context: { multiTenantEnabled: true, tenants: [{ id: 99 }] } });
  const denied = await call('reset_user_allowance', { username: 'alice', confirm: true });
  assert.match(denied.content[0].text, /cannot access the configured tenant/);
  assert.equal((await call('reset_user_allowance', { username: '..', confirm: true })).isError, true);
  assert.equal((await call('set_user_disabled', { username: 'alice', disabled: true, confirm: false })).isError, true);
  assert.deepEqual(calls.map(c => c.key), ['GET /api/auth/context']);
});

test('plan CRUD reads the exact tenant plan and keeps untouched limits and disconnect settings', async t => {
  const base = { id: 7, tenant_id: 12, name: 'Day', data_limit_mb: 1024, time_limit_seconds: 60, reset_period: 'daily', auto_pod_on_data_depleted: 1, auto_pod_on_time_depleted: 0 };
  let plan;
  const { call } = await connect(t, {
    'GET /api/plans': () => Response.json(plan ? [plan] : []),
    'GET /api/plans/7/stats': () => plan ? Response.json({ plan, total_users: 0 }) : new Response(null, { status: 404 }),
    'POST /api/plans': body => { plan = { ...base, ...body }; return Response.json({ success: true }); },
    'PUT /api/plans/7': body => { plan = { id: 7, tenant_id: 12, ...body }; return Response.json({ success: true }); },
    'DELETE /api/plans/7': () => { plan = null; return Response.json({ success: true }); },
  });
  const args = { planId: 7, confirm: true };
  result(await call('create_plan', { name: 'Day', dataLimitMb: 1024, timeLimitSeconds: 60, resetPeriod: 'daily', autoDisconnectOnDataDepleted: true, confirm: true }));
  assert.equal(result(await call('get_plan', { planId: 7 })).data_limit_mb, 1024);
  result(await call('update_plan', { ...args, timeLimitSeconds: 180 }));
  assert.deepEqual(plan, { ...base, time_limit_seconds: 180, auto_pod_on_data_depleted: true, auto_pod_on_time_depleted: false });
  result(await call('delete_plan', args));
  assert.equal(plan, null);
});

test('profile CRUD preserves NAS, VLAN, reply attributes and downstream settings on partial edits', async t => {
  let state;
  const data = () => ({ checks: (state?.nas_ips ?? []).map(value => ({ groupname: 'staff', tenant_id: 12, attribute: 'NAS-IP-Address', op: '+=', value })),
    replies: (state ? [{ attribute: 'Tunnel-Type', value: 'VLAN' }, { attribute: 'Tunnel-Medium-Type', value: 'IEEE-802' }, { attribute: 'Tunnel-Private-Group-ID', value: state.vlan_id }, ...state.reply_attributes] : []).map(row => ({ groupname: 'staff', tenant_id: 12, op: '=', ...row })),
    downstreamRoutes: state?.downstream_destination_id ? [{ profile_name: 'staff', downstream_destination_id: state.downstream_destination_id, downstream_mode: state.downstream_mode, downstream_validate_response: state.downstream_validate_response ? 1 : 0 }] : [],
    userCounts: state ? [{ groupname: 'staff', users: 1 }] : [] });
  const { call } = await connect(t, {
    'GET /api/profiles/data': () => Response.json(data()),
    'POST /api/profiles/staff': body => { state = body; return Response.json({ success: true }); },
    'DELETE /api/profiles/staff': () => { state = null; return Response.json({ success: true }); },
  });
  const args = { name: 'staff', confirm: true };
  result(await call('create_profile', { ...args, nasIps: ['192.0.2.3'], vlanId: 24, replyAttributes: [{ attribute: 'Session-Timeout', value: '300' }], downstream: { destinationId: 5, mode: 'duplicate', validateResponse: true } }));
  assert.equal(result(await call('get_profile', { name: 'staff' })).vlanId, 24);
  result(await call('update_profile', { ...args, vlanId: 25 }));
  assert.deepEqual(state, { nas_ips: ['192.0.2.3'], vlan_id: '25', reply_attributes: [{ attribute: 'Session-Timeout', value: '300' }],
    downstream_destination_id: 5, downstream_mode: 'duplicate', downstream_validate_response: true });
  const blocked = await call('delete_profile', args);
  assert.equal(blocked.isError, true);
  result(await call('delete_profile', { ...args, removeAssignments: true }));
  assert.equal(state, null);
});

test('assignment changes only the requested field, verifies the result and skips same-plan resets', async t => {
  let user = { username: 'alice', plan_id: null, profile: null, password: 'never-return' };
  const plan = { id: 7, tenant_id: 12 };
  const { call, calls } = await connect(t, {
    'GET /api/plans/7/stats': { plan },
    'GET /api/profiles': ['staff'],
    'GET /api/users': () => Response.json({ items: [user], totalPages: 1 }),
    'PUT /api/users/alice': body => { user = { ...user, ...body }; return Response.json({ success: true }); },
  });
  const args = { username: 'alice', confirm: true };
  assert.equal(result(await call('set_user_plan', { ...args, planId: 7 })).changed, true);
  assert.equal(result(await call('set_user_plan', { ...args, planId: 7 })).changed, false);
  result(await call('set_user_profile', { ...args, profile: 'staff' }));
  result(await call('set_user_plan', { ...args, planId: null }));
  result(await call('set_user_profile', { ...args, profile: null }));
  assert.deepEqual(calls.filter(c => c.key.startsWith('PUT')).map(c => c.body), [{ plan_id: 7 }, { profile: 'staff' }, { plan_id: null }, { profile: null }]);
});

test('a profile save that did not persist the requested settings is reported as unverified', async t => {
  const { call } = await connect(t, {
    'GET /api/profiles/data': { checks: [], replies: [{ groupname: 'staff', tenant_id: 12, attribute: 'Session-Timeout', op: '=', value: '300' }], userCounts: [], downstreamRoutes: [] },
    'POST /api/profiles/staff': { success: true },
  });
  const response = await call('update_profile', { name: 'staff', vlanId: 24, confirm: true });
  assert.match(response.content[0].text, /readback did not confirm/);
});

test('catalog operations reject foreign plan records, destructive deletes without opt-in, and lossy profile edits', async t => {
  const { call, calls } = await connect(t, {
    'GET /api/plans/8/stats': { plan: { id: 8, tenant_id: 99 } },
    'GET /api/plans/7/stats': { plan: { id: 7, tenant_id: 12 }, total_users: 4 },
    'GET /api/profiles/data': { checks: [{ groupname: 'staff', tenant_id: 12, attribute: 'NAS-Identifier', op: '==', value: 'edge' }], replies: [], userCounts: [], downstreamRoutes: [] },
  });
  assert.match((await call('set_user_plan', { username: 'alice', planId: 8, confirm: true })).content[0].text, /outside the configured tenant/);
  assert.match((await call('delete_plan', { planId: 7, confirm: true })).content[0].text, /Still assigned/);
  assert.match((await call('update_profile', { name: 'staff', vlanId: 24, confirm: true })).content[0].text, /cannot safely preserve/);
  assert.ok(calls.every(c => c.key.startsWith('GET')));
});
