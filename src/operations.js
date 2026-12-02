import { z } from 'zod';
import { registerCatalog } from './catalog.js';

const positiveInt = z.number().int().positive();
const pagination = {
  page: positiveInt.optional(),
  pageSize: z.union([z.literal(25), z.literal(50), z.literal(100)]).optional(),
};
const usernameFilter = z.string().min(1).max(100).optional();
const lookupLimit = { limit: positiveInt.max(1000).optional() };
const nasFields = ['id', 'nasname', 'shortname', 'type', 'description', 'tenant_id', 'tenant_name', 'radsec_enabled', 'downstream_destination_id', 'downstream_mode', 'downstream_validate_response'];
const confirm = z.literal(true).describe('Set only after the user has confirmed this exact change.');
const userTarget = {
  username: z.string().min(1).max(253).refine(value => !['.', '..'].includes(value) && value.trim() !== '', 'Enter a valid RADIUS username'),
  confirm,
};
const nasInput = {
  nasIp: z.ipv4(),
  shortName: z.string().min(1).max(32).refine(value => value.trim().length > 0, 'Short name cannot be blank'),
  sharedSecret: z.string().min(1).max(60).regex(/^[^\x00-\x1f\x7f]+$/, 'Shared secret cannot contain control characters').describe('NAS shared secret; not returned in tool results.'),
  type: z.string().min(1).max(30),
  description: z.string().max(200),
};
const nasTarget = { id: positiveInt, expectedNasIp: z.ipv4(), confirm };
const queryPage = ({ page = 1, pageSize = 25 }) => ({ page, page_size: pageSize });
const pick = (value, fields) => Object.fromEntries(fields.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));

function currentNasSettings(row) {
  const fields = ['shortname', 'type', 'description', 'dynamic_auth_attributes', 'radsec_enabled', 'downstream_destination_id', 'downstream_mode', 'downstream_validate_response'];
  const incompatible = () => new Error('This RadiusStack API response cannot safely preserve the existing NAS settings');
  if (fields.some(key => !Object.hasOwn(row, key))) throw incompatible();
  const settings = pick(row, fields);
  for (const key of ['radsec_enabled', 'downstream_validate_response']) {
    if (![0, 1, '0', '1', false, true].includes(settings[key])) throw incompatible();
    settings[key] = [1, '1', true].includes(settings[key]);
  }
  if (typeof settings.dynamic_auth_attributes === 'string') {
    try { settings.dynamic_auth_attributes = JSON.parse(settings.dynamic_auth_attributes); }
    catch { throw incompatible(); }
  }
  return settings;
}

async function resolveScope(client, request) {
  const context = await request('/api/auth/context');
  if (typeof context?.multiTenantEnabled !== 'boolean') throw new Error('RadiusStack did not return a valid tenant context');
  if (!context.multiTenantEnabled) {
    if (client.tenantId && client.tenantId !== 'global') throw new Error('RADIUSSTACK_TENANT_ID selects a tenant but RadiusStack is in single-tenant mode');
    return null;
  }
  if (!client.tenantId || client.tenantId === 'global') throw new Error('Set RADIUSSTACK_TENANT_ID to one numeric tenant ID for this operation');
  if (!Array.isArray(context.tenants) || !context.tenants.some(tenant => String(tenant?.id) === client.tenantId)) {
    throw new Error('The API key cannot access the configured tenant');
  }
  return client.tenantId;
}

function scopedRows(rows, tenantId) {
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new Error('RadiusStack did not return a valid record list');
  }
  if (rows.some(row => tenantId === null ? row.tenant_id != null : String(row.tenant_id) !== tenantId)) {
    throw new Error('RadiusStack returned a record outside the configured tenant scope');
  }
  return rows;
}

function pagedRecords(data, tenantId, fields) {
  return { ...pick(data ?? {}, ['total', 'page', 'pageSize', 'totalPages']), items: scopedRows(data?.items, tenantId).map(row => pick(row, fields)) };
}

export function registerOperations(server, client, jsonResult, errorResult) {
  const request = (path, options) => client.request(path, { ...options, safeErrors: true });
  const nasRows = async tenantId => scopedRows(await request('/api/nas'), tenantId);
  const targetNas = (rows, { id, expectedNasIp }) => {
    const row = rows.find(item => Number(item.id) === id && item.nasname === expectedNasIp);
    if (!row) throw new Error('No NAS matches that ID and IPv4 address in the configured scope');
    return row;
  };
  const write = async (path, method, body) => {
    const data = await request(path, { method, body });
    if (data?.success !== true) throw new Error('RadiusStack did not confirm the write; check its state before retrying');
    return { success: true, ...(typeof data.radius_reloaded === 'boolean' ? { radius_reloaded: data.radius_reloaded } : {}) };
  };
  const register = (name, title, description, inputSchema, operation,
    { readOnly = true, destructive = false, idempotent = readOnly } = {}) => {
    server.registerTool(`radiusstack_${name}`, {
      title, description, inputSchema: z.strictObject(inputSchema),
      annotations: { readOnlyHint: readOnly, destructiveHint: destructive, idempotentHint: idempotent },
    }, async args => {
      try { return jsonResult(await operation(args, await resolveScope(client, request))); }
      catch (error) { return errorResult(error); }
    });
  };

  register('list_auth_failures', 'List recent RADIUS authentication failures',
    'Read the latest Access-Reject events, newest first. Requires reports read permission. Passwords and reply messages are excluded.',
    { ...pagination, username: usernameFilter, nasIp: z.ipv4().optional() },
    async (args, tenantId) => pagedRecords(await request('/api/logs/auth', { query: {
      ...queryPage(args), username: args.username, nasip: args.nasIp, reply: 'Access-Reject',
    } }), tenantId, ['id', 'username', 'reply', 'authdate', 'nasipaddress', 'callingstationid', 'calledstationid', 'tenant_id', 'tenant_name']));

  register('list_active_sessions', 'List active RADIUS sessions',
    'Read active accounting sessions. Requires reports read permission.',
    { ...pagination, username: usernameFilter, nasIp: z.ipv4().optional() },
    async (args, tenantId) => pagedRecords(await request('/api/sessions/active', { query: {
      ...queryPage(args), username: args.username, nasip: args.nasIp,
    } }), tenantId, ['radacctid', 'acctsessionid', 'username', 'nasipaddress', 'framedipaddress', 'framedipv6address', 'callingstationid', 'calledstationid', 'acctstarttime', 'acctupdatetime', 'acctsessiontime', 'acctinputoctets', 'acctoutputoctets', 'tenant_id', 'tenant_name']));

  register('list_audit_logs', 'List RadiusStack administrative audit events',
    'Read audit events, newest first. Requires admins read permission. Raw details are excluded.',
    { ...pagination, result: z.enum(['success', 'failed', 'denied']).optional(), startDate: z.iso.date().optional(), endDate: z.iso.date().optional() },
    async (args, tenantId) => {
      if (args.startDate && args.endDate && args.startDate > args.endDate) throw new Error('startDate must not be after endDate');
      return pagedRecords(await request('/api/audit', { query: {
        ...queryPage(args), result: args.result,
        start_date: args.startDate && `${args.startDate} 00:00:00`,
        end_date: args.endDate && `${args.endDate} 23:59:59.999999`,
      } }), tenantId, ['id', 'admin_username', 'timestamp', 'origin', 'action', 'result', 'ip_address', 'tenant_id', 'tenant_name']);
    });

  register('list_nas', 'List RadiusStack NAS clients',
    'Read NAS inventory without shared secrets. Requires NAS read permission.', pagination,
    async ({ page: requestedPage = 1, pageSize = 25 }, tenantId) => {
      const rows = (await nasRows(tenantId)).sort((a, b) => Number(a.id) - Number(b.id));
      const total = rows.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const page = Math.min(requestedPage, totalPages);
      return { items: rows.slice((page - 1) * pageSize, page * pageSize).map(row => pick(row, nasFields)), total, page, pageSize, totalPages };
    });

  register('list_profiles', 'List RadiusStack RADIUS profiles',
    'Look up RADIUS profile (group) names. Requires users read permission.', lookupLimit,
    async ({ limit = 100 }) => {
      const names = await request('/api/profiles', { query: { limit } });
      if (!Array.isArray(names) || names.some(name => typeof name !== 'string')) throw new Error('RadiusStack did not return a valid profile list');
      return names.slice(0, limit);
    });

  register('list_plans', 'List RadiusStack usage plans',
    'Look up usage plan IDs, names, allowance and reset policy. Requires plans read permission.', lookupLimit,
    async ({ limit = 100 }, tenantId) => scopedRows(await request('/api/plans', { query: { limit } }), tenantId)
      .slice(0, limit).map(row => pick(row, ['id', 'name', 'data_limit_mb', 'time_limit_seconds', 'reset_period', 'depleted_users', 'tenant_id'])));

  register('create_nas', 'Create a RADIUS NAS client',
    'Add a NAS in the configured scope. Requires NAS write permission. RadiusStack may restart its RADIUS service; confirm first.',
    { ...nasInput, type: nasInput.type.optional(), description: nasInput.description.optional(), confirm },
    async ({ nasIp, shortName, sharedSecret, type = 'other', description = 'RADIUS Client' }, tenantId) => {
      if ((await nasRows(tenantId)).some(row => row.nasname === nasIp)) throw new Error('A NAS already uses that IPv4 address in the configured scope');
      return write('/api/nas', 'POST', { nasname: nasIp, shortname: shortName, secret: sharedSecret, type, description });
    }, { readOnly: false });

  register('update_nas', 'Edit a RADIUS NAS client',
    'Edit only the supplied basic fields or rotate the shared secret. Requires NAS write permission. RadiusStack may restart its RADIUS service; confirm first.',
    { ...nasTarget, nasIp: nasInput.nasIp.optional(), shortName: nasInput.shortName.optional(),
      sharedSecret: nasInput.sharedSecret.optional(), type: nasInput.type.optional(), description: nasInput.description.optional() },
    async ({ nasIp, shortName, sharedSecret, type, description, ...target }, tenantId) => {
      if ([nasIp, shortName, sharedSecret, type, description].every(value => value === undefined)) throw new Error('Supply at least one NAS field to change');
      const rows = await nasRows(tenantId);
      const row = targetNas(rows, target);
      if (nasIp !== undefined && rows.some(other => other !== row && other.nasname === nasIp)) throw new Error('Another NAS already uses that IPv4 address in the configured scope');
      return write(`/api/nas/${target.id}`, 'PUT', {
        ...currentNasSettings(row), nasname: nasIp ?? row.nasname,
        ...(shortName !== undefined ? { shortname: shortName } : {}),
        ...(sharedSecret !== undefined ? { secret: sharedSecret } : {}),
        ...(type !== undefined ? { type } : {}),
        ...(description !== undefined ? { description } : {}),
      });
    }, { readOnly: false, destructive: true });

  register('delete_nas', 'Delete a RADIUS NAS client',
    'Delete the NAS matching the supplied ID and existing IPv4 address. This can disrupt access. Requires NAS write permission; confirm first.',
    nasTarget,
    async (target, tenantId) => {
      targetNas(await nasRows(tenantId), target);
      return write(`/api/nas/${target.id}`, 'DELETE');
    }, { readOnly: false, destructive: true });

  register('set_user_disabled', 'Disable or re-enable a RADIUS user',
    'Set whether the user can authenticate without deleting their record or disconnecting existing sessions. Requires users write permission; confirm first.',
    { ...userTarget, disabled: z.boolean() },
    ({ username, disabled }) => write(`/api/users/${encodeURIComponent(username)}`, 'PUT', { disabled }),
    { readOnly: false, destructive: true, idempotent: true });

  register('reset_user_allowance', 'Reset one RADIUS user’s usage allowance',
    'Reset the assigned plan’s usage baseline without deleting accounting history. Requires users write permission; confirm first.',
    userTarget,
    async ({ username }) => {
      try { return await write(`/api/users/${encodeURIComponent(username)}/reset-plan`, 'POST'); }
      catch (error) {
        if (error?.status === 404) throw new Error('No assigned plan was found for that user in the configured scope, or RadiusStack does not support allowance reset');
        throw error;
      }
    }, { readOnly: false, destructive: true });

  registerCatalog({ register, request, write, scopedRows, pick });
}
