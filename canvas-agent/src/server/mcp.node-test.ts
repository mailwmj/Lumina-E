import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import { canvasAgentToolNames, CANVAS_AGENT_PROTOCOL_VERSION } from '../canvas/protocol.js';
import { workflowActionSchema } from '../canvas/workflowSchema.js';
import { startHttpServer } from './http.js';
import { toMcpContent } from './mcp.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('stdio MCP initializes and lists the complete canvas tool surface', { timeout: 8_000 }, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-mcp-test-'));
  const configFile = path.join(tempDir, 'canvas-agent.json');
  const child = spawn(process.execPath, [
    path.join(PACKAGE_ROOT, 'dist/index.js'),
    'mcp',
    '--config',
    configFile,
  ], {
    cwd: PACKAGE_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  const responses = createResponseReader(child.stdout);
  try {
    send(child.stdin, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'lumina-smoke-test', version: '1.0.0' },
      },
    });
    const initialized = await responses.waitFor(1);
    assert.equal(initialized.error, undefined, stderr);
    const initialization = initialized.result as { protocolVersion: string; instructions?: string };
    assert.equal(initialization.protocolVersion, '2025-03-26');
    assert.match(initialization.instructions ?? '', /no fixed total call limit/i);
    assert.match(initialization.instructions ?? '', /one canvas_propose_changes/i);
    assert.match(initialization.instructions ?? '', /only when .*pending/i);
    assert.match(initialization.instructions ?? '', /explicitly authorized/i);

    send(child.stdin, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    });
    send(child.stdin, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    const listed = await responses.waitFor(2);
    assert.equal(listed.error, undefined, stderr);
    const result = listed.result as { tools?: Array<{ name?: string }> };
    assert.deepEqual(
      result.tools?.map((tool) => tool.name).sort(),
      [...canvasAgentToolNames].sort()
    );
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('converts node preview data URLs into native MCP image content', () => {
  const content = toMcpContent({
    projectId: 'project-1',
    images: [{
      nodeId: 'result-1',
      status: 'ready',
      mimeType: 'image/webp',
      dataUrl: 'data:image/webp;base64,cHJldmlldw==',
    }],
  });

  assert.equal(content[0]?.type, 'text');
  assert.doesNotMatch((content[0] as { text: string }).text, /data:image/);
  assert.deepEqual(content[1], {
    type: 'image',
    mimeType: 'image/webp',
    data: 'cHJldmlldw==',
  });
});

interface JsonRpcResponse {
  id?: number;
  result?: unknown;
  error?: unknown;
}

function send(stream: NodeJS.WritableStream, message: unknown): void {
  stream.write(`${JSON.stringify(message)}\n`);
}

function createResponseReader(stream: NodeJS.ReadableStream) {
  let buffer = '';
  const responses = new Map<number, JsonRpcResponse>();
  const waiters = new Map<number, (value: JsonRpcResponse) => void>();
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) {
        const message = JSON.parse(line) as JsonRpcResponse;
        if (typeof message.id === 'number') {
          const waiter = waiters.get(message.id);
          if (waiter) {
            waiters.delete(message.id);
            waiter(message);
          } else {
            responses.set(message.id, message);
          }
        }
      }
      newlineIndex = buffer.indexOf('\n');
    }
  });

  return {
    waitFor(id: number): Promise<JsonRpcResponse> {
      const existing = responses.get(id);
      if (existing) {
        responses.delete(id);
        return Promise.resolve(existing);
      }
      return new Promise((resolve) => {
        waiters.set(id, resolve);
      });
    },
  };
}

test('stdio checks the protocol version on every modern request', { timeout: 8_000 }, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-modern-'));
  const child = spawn(process.execPath, [
    path.join(PACKAGE_ROOT, 'dist/index.js'), 'mcp', '--config', path.join(tempDir, 'config.json'),
  ]);
  const responses = createResponseReader(child.stdout);
  const request = (id: number, method: string, version: string) => {
    send(child.stdin, {
      jsonrpc: '2.0', id, method, params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientInfo': { name: 'lumina-wire-test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    return responses.waitFor(id);
  };
  try {
    const discovered = await request(1, 'server/discover', '2026-07-28');
    assert.equal(discovered.error, undefined);
    assert.ok((discovered.result as { supportedVersions: string[] }).supportedVersions.includes('2026-07-28'));
    const rejected = await request(2, 'tools/list', '2099-01-01');
    assert.equal((rejected.error as { code: number }).code, -32022);
    assert.equal(rejected.result, undefined);
    const listed = await request(3, 'tools/list', '2026-07-28');
    assert.equal(listed.error, undefined);
    const { tools } = listed.result as { tools: { name: string }[] };
    assert.deepEqual(tools.map(tool => tool.name).sort(), [...canvasAgentToolNames].sort());
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('SDK clients rediscover the same private live project and reject stale generation before dispatch', {
  timeout: 15_000,
}, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-sdk-'));
  const configFile = path.join(tempDir, 'config.json');
  const config = { url: 'http://127.0.0.1:0', token: randomUUID(), origins: [] };
  const server = startHttpServer(config);
  const controller = new AbortController();
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const url = 'http://127.0.0.1:' + address.port;
    fs.writeFileSync(configFile, JSON.stringify({ ...config, url }), { mode: 0o600 });
    const headers = { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' };
    const events = await fetch(url + '/events?clientId=editor', { headers, signal: controller.signal });
    assert.equal(events.status, 200);
    const projectId = randomUUID();
    const revision = randomUUID();
    const state = await fetch(url + '/canvas/state?clientId=editor', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        protocolVersion: CANVAS_AGENT_PROTOCOL_VERSION,
        projectId, projectName: 'Isolated project', revision, nodes: [], edges: [],
        selectedNodeIds: [], viewport: { x: 0, y: 0, zoom: 1 }, capabilities: {},
      }),
    });
    assert.equal(state.status, 200);
    for (const mode of ['auto', 'legacy'] as const) {
      const client = new Client({ name: 'lumina-sdk-test', version: '1' }, {
        versionNegotiation: { mode },
      });
      try {
        await client.connect(new StdioClientTransport({
          command: process.execPath,
          args: [path.join(PACKAGE_ROOT, 'dist/index.js'), 'mcp', '--config', configFile],
        }));
        if (mode === 'auto') {
          assert.ok(client.getDiscoverResult()?.supportedVersions.includes('2026-07-28'));
        }
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map(tool => tool.name).sort(), [...canvasAgentToolNames].sort());
        const result = await client.callTool({ name: 'canvas_get_state', arguments: {} });
        assert.equal(result.content[0].type, 'text');
        const snapshot = JSON.parse(result.content[0].text);
        assert.equal(snapshot.projectId, projectId);
        assert.equal(snapshot.revision, revision);
        assert.ok(!JSON.stringify(result).includes(config.token));
        assert.ok(!JSON.stringify(result).includes(configFile));
        const stale = await client.callTool({
          name: 'canvas_run_workflow',
          arguments: { projectId, baseRevision: 'old', nodeIds: ['image'], requestId: 'first' },
        });
        assert.ok(stale.isError);
        assert.match(JSON.stringify(stale.content), /REVISION_STALE/);
      } finally {
        await client.close();
      }
    }
  } finally {
    controller.abort();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('workflow inputs are strict and preserve frame order and zero-duration fixed pricing', () => {
  const shot = {
    id: '01',
    image: { prompt: 'sketch', outputCount: 4 },
    video: { prompt: 'pan', inputMode: 'first-last', references: ['b', '$image'], duration: 0 },
  };
  const build = { type: 'build_workflow', projectId: 'p', baseRevision: 'r', shots: [shot] };
  assert.deepEqual(workflowActionSchema.parse(build), build);
  for (const invalid of [
    { ...build, run: true }, { ...build, shots: [shot, shot] },
    { ...build, shots: [{ id: 'x' }] },
    { ...build, shots: [{ ...shot, image: { prompt: ' ' } }] },
    { ...build, shots: [{ ...shot, video: { prompt: 'test', duration: -1 } }] },
    { ...build, images: [{ clientId: 'x', source: 'relative.png' }] },
    { ...build, shots: Array.from({ length: 25 }, (_, n) => ({ ...shot, id: String(n) })) },
    { type: 'run_workflow', projectId: 'p', baseRevision: 'r', requestId: 'id', nodeIds: ['a', 'a'] },
  ]) {
    assert.equal(workflowActionSchema.safeParse(invalid).success, false);
  }
});

test('diagnostics never send media paths, credentials or signed download links to a client', () => {
  const [message] = toMcpContent({
    sourceFileName: '/sensitive/thumbnail.png',
    errors: [
      { error: 'Could not read /private/sensitive/still.jpg' },
      { generationError: 'open C:\\sensitive\\still.jpg' },
      { error: 'Failure fetching https://media.invalid/still.jpg?sig=sensitive' },
      { error: 'Authorization: Bearer sensitive' },
      { error: 'No compatible model' },
    ],
  });
  assert.equal(message.type, 'text');
  assert.doesNotMatch(message.text, /sensitive/);
  assert.match(message.text, /No compatible model/);
  assert.match(message.text, /thumbnail.png/);
});
