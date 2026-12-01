'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const SERVER_PATH = path.join(ROOT, 'mcp-server', 'index.mjs');

const EXPECTED_EDITOR_TOOLS = [
  'get_project_state',
  'list_tasks',
  'get_task',
  'list_links',
  'create_task',
  'update_task',
  'delete_task',
  'move_task',
  'shift_task',
  'batch_apply',
  'create_link',
  'update_link',
  'delete_link',
  'export_json',
  'import_json',
  'export_csv',
  'load_sample_project',
  'clear_project',
  'undo',
  'redo',
  'set_zoom',
  'jump_to_today',
  'jump_to_task',
  'scroll_to_date',
  'set_search',
  'set_theme',
  'set_lock',
  'set_snap',
  'set_grid',
];

function runStaticContractChecks() {
  assert(fs.existsSync(SERVER_PATH), 'mcp-server/index.mjs must exist');
  assert(INDEX_HTML.includes('id="mcpMenuBtn"'), 'View menu must include #mcpMenuBtn');
  assert(INDEX_HTML.includes('id="mcpModal"'), 'index.html must include #mcpModal');
  assert(INDEX_HTML.includes('function runIgevMcpTool('), 'index.html must define runIgevMcpTool');
  assert(INDEX_HTML.includes("type: 'register'") || INDEX_HTML.includes('type: "register"'), 'Bridge must send register');
  assert(INDEX_HTML.includes("type: 'catalog'") || INDEX_HTML.includes('type: "catalog"'), 'Bridge must send catalog');
  assert(INDEX_HTML.includes("msg.type === 'tool_call'") || INDEX_HTML.includes('msg.type === "tool_call"'), 'Bridge must handle tool_call');
  assert(INDEX_HTML.includes("type: 'tool_result'") || INDEX_HTML.includes('type: "tool_result"'), 'Bridge must send tool_result');

  for (const toolName of EXPECTED_EDITOR_TOOLS) {
    assert(
      INDEX_HTML.includes(`'${toolName}'`) || INDEX_HTML.includes(`"${toolName}"`),
      `index.html MCP bridge missing tool: ${toolName}`,
    );
  }
}

function startMcpServer(token) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH], {
      cwd: ROOT,
      env: {
        ...process.env,
        MCP_PORT: '0',
        MCP_HOST: '127.0.0.1',
        MCP_TOKEN: token,
        MCP_RECONNECT_GRACE_MS: '500',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`Timed out waiting for MCP server startup.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }
    }, 8000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const m = stdout.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timeout);
        resolve({ child, port: Number(m[1]) });
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`MCP server exited early (${code}).\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }
    });
  });
}

function connectMockEditor(port, token, editorId, info) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
    const receivedCalls = [];
    let registeredMsg = null;

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'register', editorId, info }));
      ws.send(JSON.stringify({
        type: 'catalog',
        tools: EXPECTED_EDITOR_TOOLS.map((name) => ({
          name,
          description: `Mock ${name}`,
          inputSchema: { type: 'object', properties: {} },
        })),
      }));
    });

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === 'registered') {
        registeredMsg = msg;
        resolve({ ws, receivedCalls, registeredMsg });
      } else if (msg.type === 'tool_call') {
        receivedCalls.push(msg);
        if (msg.name === 'create_task') {
          ws.send(JSON.stringify({
            type: 'tool_result',
            id: msg.id,
            ok: true,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  editorId,
                  task: { id: 101, text: msg.arguments?.text || 'New Task' },
                }),
              }],
            },
          }));
        } else if (msg.name === 'get_project_state') {
          ws.send(JSON.stringify({
            type: 'tool_result',
            id: msg.id,
            ok: true,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({ editorId, taskCount: info.taskCount || 0 }),
              }],
            },
          }));
        }
      }
    });

    ws.addEventListener('error', (err) => reject(err));
  });
}

async function rpc(port, token, sessionId, body, extraHeaders = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    ...extraHeaders,
  };
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

async function runLiveServerTests() {
  assert.strictEqual(typeof WebSocket, 'function', 'Node global WebSocket is required');
  const token = 'test-secret-token';
  const { child, port } = await startMcpServer(token);

  try {
    // 1. Initial /health check
    const healthBefore = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
    assert.strictEqual(healthBefore.ok, true);
    assert.strictEqual(healthBefore.service, 'igev-mcp-server');
    assert.strictEqual(healthBefore.editor, 'not-connected');
    assert.strictEqual(healthBefore.tools, 32);

    // 2. Unauthorized /mcp rejection
    const unauth = await rpc(port, '', null, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.strictEqual(unauth.status, 401, 'Missing token must return 401');

    // 3. Initialize session
    const initRes = await rpc(port, token, null, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', clientInfo: { name: 'test-client', version: '1.0' } },
    });
    assert.strictEqual(initRes.status, 200);
    const sessionId = initRes.headers.get('mcp-session-id');
    assert(sessionId, 'initialize must return Mcp-Session-Id header');
    const initJson = JSON.parse(initRes.text);
    assert.strictEqual(initJson.result.serverInfo.name, 'igev-mcp-server');

    // 4. Notification -> 202
    const notifRes = await rpc(port, token, sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.strictEqual(notifRes.status, 202);

    // 5. Ping + tools/list + resources/list + resources/read + prompts/list + prompts/get
    const pingRes = await rpc(port, token, sessionId, { jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.strictEqual(pingRes.status, 200);

    const toolsRes = JSON.parse((await rpc(port, token, sessionId, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).text);
    assert.strictEqual(toolsRes.result.tools.length, 32);

    const resList = JSON.parse((await rpc(port, token, sessionId, { jsonrpc: '2.0', id: 4, method: 'resources/list' })).text);
    assert(resList.result.resources.some((r) => r.uri === 'igev://docs/overview'));

    const resRead = JSON.parse((await rpc(port, token, sessionId, {
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: 'igev://docs/overview' },
    })).text);
    assert(resRead.result.contents[0].text.includes('IGEV MCP Server Overview'));

    const promptsList = JSON.parse((await rpc(port, token, sessionId, { jsonrpc: '2.0', id: 6, method: 'prompts/list' })).text);
    assert.strictEqual(promptsList.result.prompts[0].name, 'roadmap-quickstart');

    const promptGet = JSON.parse((await rpc(port, token, sessionId, {
      jsonrpc: '2.0',
      id: 7,
      method: 'prompts/get',
      params: { name: 'roadmap-quickstart', arguments: { goal: 'Launch Q1' } },
    })).text);
    assert(promptGet.result.messages[0].content.text.includes('Launch Q1'));

    // 6. SSE Accept header
    const sseRes = await rpc(
      port,
      token,
      sessionId,
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'get_igev_reference', arguments: { topic: 'examples' } } },
      { Accept: 'text/event-stream' },
    );
    assert.strictEqual(sseRes.status, 200);
    assert(sseRes.headers.get('content-type').includes('text/event-stream'));
    assert(sseRes.text.includes('event: message') && sseRes.text.includes('batch_apply'));

    // 7. Connect two mock browser editors and test multi-editor selection + tool forwarding
    const ed1 = await connectMockEditor(port, token, 'tab-alpha', { taskCount: 3, linkCount: 1, zoomLevel: 'month', theme: 'light', locked: false });
    const ed2 = await connectMockEditor(port, token, 'tab-beta', { taskCount: 9, linkCount: 4, zoomLevel: 'week', theme: 'void', locked: false });

    const healthAfter = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
    assert.strictEqual(healthAfter.editor, 'connected');
    assert.strictEqual(healthAfter.connectedEditors, 2);
    assert.strictEqual(healthAfter.activeEditorId, 'tab-alpha');

    const listEd = JSON.parse((await rpc(port, token, sessionId, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'list_connected_editors', arguments: {} },
    })).text);
    const listEdParsed = JSON.parse(listEd.result.content[0].text);
    assert.strictEqual(listEdParsed.connectedCount, 2);

    // Select tab-beta for this MCP session
    await rpc(port, token, sessionId, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'select_editor', arguments: { editorId: 'tab-beta' } },
    });

    // Forward create_task with a large payload (> 70 KB) to test 16-bit WebSocket frame encoding/decoding
    const bigDescription = 'X'.repeat(70 * 1024);
    const callRes = JSON.parse((await rpc(port, token, sessionId, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'create_task', arguments: { text: bigDescription } },
    })).text);
    const createdPayload = JSON.parse(callRes.result.content[0].text);
    assert.strictEqual(createdPayload.ok, true);
    assert.strictEqual(createdPayload.editorId, 'tab-beta');
    assert.strictEqual(createdPayload.task.text.length, 70 * 1024);
    assert.strictEqual(ed2.receivedCalls.length, 1);
    assert.strictEqual(ed1.receivedCalls.length, 0);

    // 8. Session teardown via DELETE /mcp
    const delRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sessionId },
    });
    assert.strictEqual(delRes.status, 200);

    ed1.ws.close();
    ed2.ws.close();
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} resolve(); }, 1500);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }
}

(async () => {
  runStaticContractChecks();
  await runLiveServerTests();
  console.log('MCP server tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
