import { z } from 'zod';

const id = z.number().int().positive().max(2147483647);
const limit = z.number().int().min(0).max(2147483647);
const name = max => z.string().min(1).max(max).refine(s => s === s.trim() && !/[\x00-\x1f\x7f]/.test(s), 'Use a nonblank name without surrounding whitespace or control characters');
const profileName = name(64).refine(s => !['.', '..', 'data', 'attributes', 'nas', '__no_profile__'].includes(s.toLowerCase()) && !/[\\/]/.test(s), 'Reserved or invalid profile name');
const confirm = z.literal(true).describe('Set only after the user has confirmed this exact change.');
const removeAssignments = z.boolean().optional().describe('Explicitly allow deleting an object that still has assignments.');
const planSettings = z.strictObject({
  name: name(100), dataLimitMb: limit, timeLimitSeconds: limit,
  resetPeriod: z.enum(['daily', 'weekly', 'monthly', 'never']),
  autoDisconnectOnDataDepleted: z.boolean(), autoDisconnectOnTimeDepleted: z.boolean(),
});
const routeSettings = z.strictObject({ destinationId: id, mode: z.enum(['duplicate', 'proxy-only']), validateResponse: z.boolean().optional() })
  .refine(r => r.mode === 'duplicate' || !r.validateResponse, 'Response validation requires duplicate mode');
const vlanAttributes = ['Tunnel-Type', 'Tunnel-Medium-Type', 'Tunnel-Private-Group-ID'];
const profileSettings = z.strictObject({
  nasIps: z.array(z.ipv4()).max(256), vlanId: z.number().int().min(1).max(4094).nullable(),
  replyAttributes: z.array(z.strictObject({ attribute: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/), value: name(253) })).max(256)
    .refine(rows => rows.every(r => !vlanAttributes.some(a => a.toLowerCase() === r.attribute.toLowerCase())), 'Use vlanId for VLAN attributes'),
  downstream: routeSettings.nullable(),
});
const writeHints = { readOnly: false, destructive: true };
const collator = new Intl.Collator('en', { sensitivity: 'base' });
const sameName = (a, b) => typeof a === 'string' && collator.compare(a, b) === 0;
const planPath = planId => `/api/plans/${planId}`;
const profilePath = name => `/api/profiles/${encodeURIComponent(name)}`;
const boolean = value => [true, 1, '1'].includes(value) ? true : [false, 0, '0'].includes(value) ? false : undefined;
const changed = settings => { if (!Object.keys(settings).length) throw new Error('Supply at least one setting to change'); };

function planBody(settings) {
  const s = planSettings.parse({ dataLimitMb: 0, timeLimitSeconds: 0, resetPeriod: 'never',
    autoDisconnectOnDataDepleted: false, autoDisconnectOnTimeDepleted: false, ...settings });
  return { name: s.name, data_limit_mb: s.dataLimitMb, time_limit_seconds: s.timeLimitSeconds, reset_period: s.resetPeriod,
    auto_pod_on_data_depleted: s.autoDisconnectOnDataDepleted, auto_pod_on_time_depleted: s.autoDisconnectOnTimeDepleted };
}

function currentPlanSettings(p) {
  const flags = [boolean(p.auto_pod_on_data_depleted), boolean(p.auto_pod_on_time_depleted)];
  if (flags.includes(undefined) || p.reset_period == null || p.data_limit_mb == null || p.time_limit_seconds == null) {
    throw new Error('RadiusStack did not return all settings needed to safely edit this plan');
  }
  return { name: p.name, dataLimitMb: p.data_limit_mb, timeLimitSeconds: p.time_limit_seconds,
    resetPeriod: p.reset_period, autoDisconnectOnDataDepleted: flags[0], autoDisconnectOnTimeDepleted: flags[1] };
}

function profileBody(settings) {
  const { nasIps = [], vlanId = null, replyAttributes = [], downstream = null } = profileSettings.partial().parse(settings);
  return { nas_ips: [...new Set(nasIps)], vlan_id: vlanId === null ? '' : String(vlanId), reply_attributes: replyAttributes,
    ...(downstream ? { downstream_destination_id: downstream.destinationId, downstream_mode: downstream.mode, downstream_validate_response: downstream.validateResponse ?? false } : {}) };
}

function parseProfile(raw, profile) {
  const { checks, replies, routes, assignedObjects } = raw;
  const values = attr => replies.filter(r => r.attribute === attr).map(r => r.value);
  const vlan = values(vlanAttributes[2]);
  const hasVlan = vlanAttributes.some(attr => values(attr).length);
  const nasIps = checks.filter(r => r.attribute === 'NAS-IP-Address' && r.op === '+=').map(r => r.value);
  const replyAttributes = replies.filter(r => !vlanAttributes.includes(r.attribute)).map(({ attribute, value }) => ({ attribute, value }));
  const routing = routes[0];
  const downstream = routing ? { destinationId: Number(routing.downstream_destination_id), mode: routing.downstream_mode,
    validateResponse: boolean(routing.downstream_validate_response) } : null;
  const settings = { nasIps, vlanId: vlan.length ? Number(vlan[0]) : null, replyAttributes, downstream };
  const editable = checks.length === nasIps.length && replies.every(r => r.op === '=') && routes.length <= 1
    && (!routing || downstream.validateResponse !== undefined)
    && (!hasVlan || (vlan.length === 1 && JSON.stringify(values('Tunnel-Type')) === '["VLAN"]' && JSON.stringify(values('Tunnel-Medium-Type')) === '["IEEE-802"]'))
    && profileSettings.safeParse(settings).success;
  return { name: profile, ...settings, assignedObjects, editable,
    checks: checks.map(({ attribute, op, value }) => ({ attribute, op, value })), replies: replies.map(({ attribute, op, value }) => ({ attribute, op, value })) };
}

export function registerCatalog({ register, request, write, scopedRows, pick }) {
  const planKeys = ['id', 'tenant_id', 'name', 'data_limit_mb', 'time_limit_seconds', 'reset_period', 'auto_pod_on_data_depleted', 'auto_pod_on_time_depleted'];
  const plans = async tenant => scopedRows(await request('/api/plans'), tenant);
  const planStats = async (planId, tenant) => {
    const stats = await request(`${planPath(planId)}/stats`);
    const [plan] = scopedRows([stats?.plan], tenant);
    if (Number(plan.id) !== planId) throw new Error('RadiusStack returned a different plan');
    return { plan, assignedObjects: stats.total_users };
  };
  const profileData = async (profile, tenant) => {
    const data = await request('/api/profiles/data');
    const checks = scopedRows(data?.checks, tenant).filter(r => sameName(r.groupname, profile));
    const replies = scopedRows(data?.replies, tenant).filter(r => sameName(r.groupname, profile));
    if (!Array.isArray(data.userCounts) || !Array.isArray(data.downstreamRoutes)) throw new Error('RadiusStack did not return profile counts and routing settings');
    const counts = data.userCounts.filter(r => sameName(r?.groupname, profile));
    const routes = data.downstreamRoutes.filter(r => sameName(r?.profile_name, profile));
    const assignedObjects = counts.length ? Number(counts[0].users) : 0;
    if (counts.length > 1 || !Number.isSafeInteger(assignedObjects) || assignedObjects < 0) throw new Error('RadiusStack returned an invalid profile assignment count');
    const names = [checks[0]?.groupname, replies[0]?.groupname, counts[0]?.groupname, routes[0]?.profile_name];
    return { checks, replies, routes, assignedObjects, existingName: names.find(s => typeof s === 'string') };
  };
  const existingProfile = async (profile, tenant) => {
    const data = await profileData(profile, tenant);
    if (data.existingName !== profile) throw new Error('No profile matches that exact name in the selected scope');
    return data;
  };
  const deletionGuard = (count, allowed) => {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('RadiusStack did not return a valid assignment count');
    if (count && !allowed) throw new Error(`Still assigned to ${count} users or devices; unassign them first or explicitly confirm removeAssignments`);
  };
  const notVerified = () => new Error('RadiusStack accepted the change, but readback did not confirm it. Check its state before retrying.');
  const saveProfile = async (name, settings, tenant) => {
    const body = profileBody(settings);
    await write(profilePath(name), 'POST', body);
    const updated = parseProfile(await existingProfile(name, tenant), name);
    if (!updated.editable) throw notVerified();
    const { nasIps, vlanId, replyAttributes, downstream } = updated;
    const expected = { ...body };
    if (!body.nas_ips.length && !body.vlan_id && !body.reply_attributes.length) {
      expected.reply_attributes = [{ attribute: 'Reply-Message', value: `Assigned to ${name} profile` }];
    }
    const normalized = b => ({ ...b, nas_ips: [...b.nas_ips].sort(), reply_attributes: b.reply_attributes.map(r => JSON.stringify([r.attribute, r.value])).sort() });
    if (JSON.stringify(normalized(profileBody({ nasIps, vlanId, replyAttributes, downstream }))) !== JSON.stringify(normalized(expected))) throw notVerified();
    return updated;
  };

  register('get_plan', 'View a usage plan', 'Read plan limits, reset policy, auto-disconnect flags and assignment count. Requires plans read permission.', { planId: id }, async ({ planId }, tenant) => {
    const { plan, assignedObjects } = await planStats(planId, tenant);
    return { ...pick(plan, planKeys), assignedObjects };
  });
  register('create_plan', 'Create a usage plan', 'Create a plan. Zero means unlimited. Requires plans write permission and confirmation.', { ...planSettings.partial().shape, name: planSettings.shape.name, confirm }, async ({ confirm: _, ...settings }, tenant) => {
    if ((await plans(tenant)).some(p => sameName(p.name, settings.name))) throw new Error('A plan already uses that name');
    const body = planBody(settings);
    await write('/api/plans', 'POST', body);
    const matches = (await plans(tenant)).filter(p => p.name === settings.name);
    if (matches.length !== 1 || JSON.stringify(planBody(currentPlanSettings(matches[0]))) !== JSON.stringify(body)) throw notVerified();
    return pick(matches[0], planKeys);
  }, writeHints);
  register('update_plan', 'Edit a usage plan', 'Update only supplied plan settings. Requires plans write permission and confirmation.', { planId: id, confirm, ...planSettings.partial().shape }, async ({ planId, confirm: _, ...settings }, tenant) => {
    changed(settings);
    const { plan } = await planStats(planId, tenant);
    if (settings.name !== undefined && settings.name !== plan.name && (await plans(tenant)).some(p => Number(p.id) !== planId && sameName(p.name, settings.name))) throw new Error('A plan already uses that name');
    const body = planBody({ ...currentPlanSettings(plan), ...settings });
    await write(planPath(planId), 'PUT', body);
    const updated = (await planStats(planId, tenant)).plan;
    if (JSON.stringify(planBody(currentPlanSettings(updated))) !== JSON.stringify(body)) throw notVerified();
    return pick(updated, planKeys);
  }, writeHints);
  register('delete_plan', 'Delete a usage plan', 'Delete a plan. This removes its assignments and their usage baselines. Requires plans write permission and confirmation.', { planId: id, confirm, removeAssignments }, async ({ planId, removeAssignments }, tenant) => {
    deletionGuard((await planStats(planId, tenant)).assignedObjects, removeAssignments);
    await write(planPath(planId), 'DELETE');
    try { await planStats(planId, tenant); } catch (err) { if (err?.status === 404) return { success: true, planId }; throw err; }
    throw notVerified();
  }, writeHints);

  register('get_profile', 'View a RADIUS profile', 'Read NAS restrictions, VLAN, reply attributes, downstream routing and assignment count. Requires users read permission.', { name: profileName }, async ({ name }, tenant) => parseProfile(await existingProfile(name, tenant), name));
  register('create_profile', 'Create a RADIUS profile', 'Create a profile with optional NAS, VLAN, reply and routing settings. Requires users write permission and confirmation.', { name: profileName, confirm, ...profileSettings.partial().shape }, async ({ name, confirm: _, ...settings }, tenant) => {
    if ((await profileData(name, tenant)).existingName) throw new Error('A profile already uses that name');
    return saveProfile(name, settings, tenant);
  }, writeHints);
  register('update_profile', 'Edit a RADIUS profile', 'Edit supplied settings; set VLAN or downstream to null to clear it. Profiles with rules that cannot be preserved must be edited in RadiusStack. Requires users write permission and confirmation.', { name: profileName, confirm, ...profileSettings.partial().shape }, async ({ name, confirm: _, ...settings }, tenant) => {
    changed(settings);
    const { nasIps, vlanId, replyAttributes, downstream, editable } = parseProfile(await existingProfile(name, tenant), name);
    if (!editable) throw new Error('This profile has rules the API cannot safely preserve during an edit');
    return saveProfile(name, { nasIps, vlanId, replyAttributes, downstream, ...settings }, tenant);
  }, writeHints);
  register('delete_profile', 'Delete a RADIUS profile', 'Delete a profile. This unassigns its users and devices. Requires users write permission and confirmation.', { name: profileName, confirm, removeAssignments }, async ({ name, removeAssignments }, tenant) => {
    deletionGuard((await existingProfile(name, tenant)).assignedObjects, removeAssignments);
    await write(profilePath(name), 'DELETE');
    if ((await profileData(name, tenant)).existingName) throw notVerified();
    return { success: true, name };
  }, writeHints);

  const username = name(64).refine(s => !['.', '..'].includes(s) && !/[\\/]/.test(s), 'Invalid username');
  const user = async name => {
    const matches = [];
    for (let page = 1; page <= 20; page++) {
      const data = await request('/api/users', { query: { search: name, page, page_size: 100 } });
      if (!Array.isArray(data?.items) || !Number.isSafeInteger(data.totalPages) || data.totalPages < 1) throw new Error('RadiusStack did not return a paginated user list');
      matches.push(...data.items.filter(row => row.username === name).map(row => pick(row, ['username', 'profile', 'plan_id'])));
      if (page >= data.totalPages) {
        if (matches.length !== 1) throw new Error('Expected exactly one matching RADIUS user in this scope');
        return matches[0];
      }
    }
    throw new Error('Too many matching user rows to safely verify the assignment');
  };
  const assign = async (username, key, value) => {
    const current = row => {
      if (!Object.hasOwn(row, key)) throw new Error('RadiusStack did not return the current assignment');
      return row[key] == null || row[key] === '' ? null : key === 'plan_id' ? Number(row[key]) : row[key];
    };
    if (current(await user(username)) === value) return { username, [key]: value, changed: false };
    await write(`/api/users/${encodeURIComponent(username)}`, 'PUT', { [key]: value });
    if (current(await user(username)) !== value) throw notVerified();
    return { username, [key]: value, changed: true };
  };
  register('set_user_plan', 'Assign or unassign a user’s plan', 'Set planId to null to unassign. A changed assignment starts a new usage baseline. Requires plans read and users write permission; confirm first.', { username, planId: id.nullable(), confirm }, async ({ username, planId }, tenant) => {
    if (planId !== null) {
      // Single-plan stats validates the target without truncating the catalog.
      await planStats(planId, tenant);
    }
    return assign(username, 'plan_id', planId);
  }, writeHints);
  register('set_user_profile', 'Assign or unassign a user’s profile', 'Set profile to null to unassign. Replaces the current profile; requires users write permission and confirmation.', { username, profile: profileName.nullable(), confirm }, async ({ username, profile }) => {
    if (profile !== null) {
      const names = await request('/api/profiles');
      if (!Array.isArray(names) || !names.includes(profile)) throw new Error('No profile matches that exact name in the selected scope');
    }
    return assign(username, 'profile', profile);
  }, writeHints);
}
