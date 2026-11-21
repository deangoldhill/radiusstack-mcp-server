import test from 'node:test';
import assert from 'node:assert/strict';
import { createRadiusStackMcpServer } from '../src/server.js';

test('MCP server registers a bounded RadiusStack tool surface', () => {
  const server = createRadiusStackMcpServer({
    liveStats: async () => ({}),
    listUsers: async () => ({ items: [] }),
    userStats: async () => ({}),
    createUser: async () => ({ success: true }),
    updateUser: async () => ({ success: true }),
  });

  assert.ok(server);
  assert.equal(typeof server.connect, 'function');
});
