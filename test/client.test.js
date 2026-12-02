import test from 'node:test';
import assert from 'node:assert/strict';
import { RadiusStackClient, RadiusStackApiError } from '../src/client.js';

function response(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('listUsers requests the paginated RadiusStack endpoint and redacts passwords', async () => {
  let request;
  const client = new RadiusStackClient({
    baseUrl: 'https://radius.example.test/',
    apiKey: 'test-key',
    fetchImpl: async (input, init) => {
      request = { url: String(input), init };
      return response(200, { items: [{ username: 'alice', password: 'secret', disabled: false }], total: 1, page: 1, pageSize: 25, totalPages: 1 });
    },
  });

  const result = await client.listUsers({ search: 'alice', page: 1, pageSize: 25 });

  assert.equal(request.url, 'https://radius.example.test/api/users?search=alice&page=1&page_size=25');
  assert.equal(request.init.headers['X-API-Key'], 'test-key');
  assert.deepEqual(result.items, [{ username: 'alice', disabled: false }]);
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('createUser sends only supported fields and never returns the supplied password', async () => {
  let request;
  const client = new RadiusStackClient({
    baseUrl: 'https://radius.example.test',
    apiKey: 'test-key',
    fetchImpl: async (input, init) => {
      request = { url: String(input), init };
      return response(200, { success: true, enrollment: { code: 'one-time-code', expires_at: '2030-01-01T00:00:00Z' } });
    },
  });

  const result = await client.createUser({ username: 'alice', password: 'DontReturnThis!', profile: 'staff', disabled: true });

  assert.equal(request.url, 'https://radius.example.test/api/users');
  assert.equal(request.init.method, 'POST');
  assert.deepEqual(JSON.parse(request.init.body), { username: 'alice', password: 'DontReturnThis!', profile: 'staff', disabled: true });
  assert.equal(result.success, true);
  assert.equal(JSON.stringify(result).includes('DontReturnThis!'), false);
});

test('non-success API responses expose status and error without leaking credentials', async () => {
  const client = new RadiusStackClient({
    baseUrl: 'https://radius.example.test',
    apiKey: 'very-secret-api-key',
    fetchImpl: async () => response(403, { error: 'Insufficient permissions' }),
  });

  await assert.rejects(
    () => client.liveStats(),
    (error) => error instanceof RadiusStackApiError
      && error.status === 403
      && error.message === 'RadiusStack API request failed (403): Insufficient permissions'
      && !error.message.includes('very-secret-api-key'),
  );
});

test('tenant ID is forwarded as the RadiusStack tenant-selection header', async () => {
  let request;
  const client = new RadiusStackClient({
    baseUrl: 'https://radius.example.test',
    apiKey: 'test-key',
    tenantId: '7',
    fetchImpl: async (input, init) => {
      request = { url: String(input), init };
      return response(200, { items: [], total: 0, page: 1, pageSize: 25, totalPages: 1 });
    },
  });

  await client.listUsers();

  assert.equal(request.init.headers['X-Tenant-ID'], '7');
});
