export class RadiusStackApiError extends Error {
  constructor(status, message) {
    super(`RadiusStack API request failed (${status}): ${message}`);
    this.name = 'RadiusStackApiError';
    this.status = status;
  }
}

function redactUser(user) {
  if (!user || typeof user !== 'object') return user;
  const { password, ...safeUser } = user;
  return safeUser;
}

function asQuery(params) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  }
  return query.toString();
}

export class RadiusStackClient {
  constructor({ baseUrl, apiKey, fetchImpl = globalThis.fetch }) {
    if (!baseUrl || !apiKey) throw new Error('RadiusStack base URL and API key are required');
    if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');
    this.baseUrl = new URL(baseUrl).toString().replace(/\/$/, '');
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
  }

  async request(path, { method = 'GET', query, body } = {}) {
    const queryString = query ? asQuery(query) : '';
    const url = `${this.baseUrl}${path}${queryString ? `?${queryString}` : ''}`;
    const response = await this.fetchImpl(url, {
      method,
      headers: {
        'Accept': 'application/json',
        'X-API-Key': this.apiKey,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new RadiusStackApiError(response.status, data.error || response.statusText || 'Unknown error');
    return data;
  }

  async liveStats() {
    return this.request('/api/reports/live-stats');
  }

  async listUsers({ search, page, pageSize } = {}) {
    const result = await this.request('/api/users', { query: { search, page, page_size: pageSize } });
    if (Array.isArray(result)) return result.map(redactUser);
    return { ...result, items: Array.isArray(result.items) ? result.items.map(redactUser) : [] };
  }

  async userStats(username) {
    return this.request(`/api/users/${encodeURIComponent(username)}/stats`);
  }

  async createUser({ username, password, profile, planId, disabled, staticIp, totpEnabled }) {
    const body = { username, password };
    if (profile !== undefined) body.profile = profile;
    if (planId !== undefined) body.plan_id = planId;
    if (disabled !== undefined) body.disabled = disabled;
    if (staticIp !== undefined) body.static_ip = staticIp;
    if (totpEnabled !== undefined) body.totp_enabled = totpEnabled;
    const result = await this.request('/api/users', { method: 'POST', body });
    const { password: _password, ...safeResult } = result;
    return safeResult;
  }

  async updateUser(username, { password, profile, planId, disabled, staticIp, totpEnabled }) {
    const body = {};
    if (password !== undefined) body.password = password;
    if (profile !== undefined) body.profile = profile;
    if (planId !== undefined) body.plan_id = planId;
    if (disabled !== undefined) body.disabled = disabled;
    if (staticIp !== undefined) body.static_ip = staticIp;
    if (totpEnabled !== undefined) body.totp_enabled = totpEnabled;
    return this.request(`/api/users/${encodeURIComponent(username)}`, { method: 'PUT', body });
  }
}
