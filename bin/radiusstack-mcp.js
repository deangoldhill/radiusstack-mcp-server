#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { RadiusStackClient } from '../src/client.js';
import { createRadiusStackMcpServer } from '../src/server.js';

function usage() {
  return `RadiusStack MCP Server\n\nRequired environment variables:\n  RADIUSSTACK_URL        Base URL, e.g. https://radius.example.com\n  RADIUSSTACK_API_KEY    RadiusStack API key with least-privilege permissions\n\nMulti-tenant deployments:\n  RADIUSSTACK_TENANT_ID  Numeric ID of the tenant for the scoped tools\n`;
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.stdout.write(usage());
  process.exit(0);
}

const { RADIUSSTACK_URL: baseUrl, RADIUSSTACK_API_KEY: apiKey, RADIUSSTACK_TENANT_ID: tenantId } = process.env;
if (!baseUrl || !apiKey) {
  process.stderr.write('RADIUSSTACK_URL and RADIUSSTACK_API_KEY are required.\n');
  process.exit(1);
}

try {
  const url = new URL(baseUrl);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('RADIUSSTACK_URL must use http or https');
  const client = new RadiusStackClient({ baseUrl, apiKey, tenantId });
  const server = createRadiusStackMcpServer(client);
  await server.connect(new StdioServerTransport());
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Failed to start RadiusStack MCP server'}\n`);
  process.exit(1);
}
