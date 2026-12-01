#!/usr/bin/env node
/**
 * IGEV — MCP HOST SERVICE.
 *
 * Exposes the running IGEV Gantt Chart Editor & Viewer as an MCP server so any
 * external AI agent (Claude Desktop, Claude Code, Cursor, Antigravity, etc.)
 * can inspect and drive the live roadmap freely.
 *
 *   HTTP  POST   /mcp     — MCP Streamable-HTTP endpoint (JSON-RPC 2.0,
 *                           protocol 2025-06-18, JSON or SSE responses)
 *   HTTP  DELETE /mcp     — Terminate an MCP session
 *   WS           /ws      — Editor bridge: the browser tab connects here
 *                           (register / catalog / status_update / tool_call / tool_result)
 *   HTTP  GET    /health  — Live connection status, editor list, tool & resource counts
 *
 * Zero external npm dependencies (pure Node.js built-ins: http, crypto, url).
 * Binds 127.0.0.1:3061 by default (set MCP_HOST / MCP_PORT to override).
 * Optional shared secret via MCP_TOKEN env or --token=<secret>.
 */
import http from "node:http";
import { createHash, randomUUID } from "node:crypto";

const rawPort = process.env.MCP_PORT;
const PORT = rawPort !== undefined && rawPort !== "" ? Number(rawPort) : 3061;
const HOST = process.env.MCP_HOST || "127.0.0.1";
const argToken = process.argv.find((a) => a.startsWith("--token="));
const TOKEN = String(process.env.MCP_TOKEN || (argToken ? argToken.slice("--token=".length) : ""));
const RECONNECT_GRACE_MS = Math.max(0, Number(process.env.MCP_RECONNECT_GRACE_MS ?? 8000) || 0);
const EXIT_WHEN_IDLE_MS = Math.max(0, Number(process.env.MCP_EXIT_WHEN_IDLE_MS ?? 0) || 0);

if (HOST !== "127.0.0.1" && HOST !== "localhost") {
  console.warn(`[igev-mcp] WARNING: binding to ${HOST} — the editor bridge is reachable from the network. Set MCP_TOKEN to require a shared secret.`);
}

const PROTOCOL_VERSION = "2025-06-18";
const TOOL_CALL_TIMEOUT_MS = 120_000;
const HEARTBEAT_MS = 20_000;
const WS_MAX_PAYLOAD = 16 * 1024 * 1024; // 16 MiB
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function log(...args) {
  console.log("[igev-mcp]", ...args);
}

// ─── Minimal RFC 6455 WebSocket Server (zero external dependencies) ──────────

function encodeWsFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return len > 0 ? Buffer.concat([header, payloadBuf]) : header;
}

function attachWebSocketServer(httpServer, wsPath, maxPayload, onConnection) {
  const clients = new Set();

  httpServer.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (reqUrl.pathname !== wsPath) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const upgradeHdr = String(req.headers.upgrade || "").toLowerCase();
    const wsKey = String(req.headers["sec-websocket-key"] || "").trim();
    if (upgradeHdr !== "websocket" || !wsKey) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = createHash("sha1").update(wsKey + WS_GUID).digest("base64");
    socket.setNoDelay(true);
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    const listeners = {
      message: [],
      pong: [],
      close: [],
      error: [],
    };
    let readyState = 1; // OPEN
    let closedEmitted = false;
    let buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragChunks = [];
    let fragOpcode = null;
    let fragBytes = 0;

    const emit = (event, ...args) => {
      for (const fn of listeners[event] || []) {
        try { fn(...args); } catch { /* listener error */ }
      }
    };

    const finalizeClose = (code = 1000, reason = "") => {
      if (closedEmitted) return;
      closedEmitted = true;
      readyState = 3; // CLOSED
      clients.delete(ws);
      emit("close", code, Buffer.from(reason, "utf8"));
    };

    const ws = {
      OPEN: 1,
      CLOSED: 3,
      get readyState() { return readyState; },
      on(event, fn) {
        if (listeners[event]) listeners[event].push(fn);
        return ws;
      },
      send(text) {
        if (readyState !== 1) return;
        const buf = Buffer.isBuffer(text) ? text : Buffer.from(String(text), "utf8");
        socket.write(encodeWsFrame(0x1, buf));
      },
      ping() {
        if (readyState !== 1) return;
        socket.write(encodeWsFrame(0x9));
      },
      close(code = 1000, reason = "") {
        if (readyState !== 1) {
          try { socket.destroy(); } catch { /* ignore */ }
          finalizeClose(code, reason);
          return;
        }
        readyState = 3;
        try {
          const reasonBuf = Buffer.from(String(reason || ""), "utf8").subarray(0, 123);
          const payload = Buffer.alloc(2 + reasonBuf.length);
          payload.writeUInt16BE(code, 0);
          reasonBuf.copy(payload, 2);
          socket.write(encodeWsFrame(0x8, payload));
        } catch { /* ignore */ }
        try { socket.end(); } catch { /* ignore */ }
        setTimeout(() => { try { socket.destroy(); } catch { /* ignore */ } }, 100).unref?.();
        finalizeClose(code, reason);
      },
    };

    clients.add(ws);

    const processBuffer = () => {
      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(maxPayload)) {
            ws.close(1009, "Message too big");
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > maxPayload) {
          ws.close(1009, "Message too big");
          return;
        }

        const maskLen = masked ? 4 : 0;
        const frameTotal = offset + maskLen + payloadLen;
        if (buffer.length < frameTotal) return;

        let payload = buffer.subarray(offset + maskLen, frameTotal);
        if (masked) {
          const maskKey = buffer.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ maskKey[i & 3];
          }
          payload = unmasked;
        }
        buffer = buffer.subarray(frameTotal);

        if (opcode === 0x8) {
          let closeCode = 1000;
          let closeReason = "";
          if (payload.length >= 2) {
            closeCode = payload.readUInt16BE(0);
            closeReason = payload.subarray(2).toString("utf8");
          }
          try {
            if (readyState === 1) socket.write(encodeWsFrame(0x8, payload.subarray(0, 2)));
          } catch { /* ignore */ }
          try { socket.end(); } catch { /* ignore */ }
          finalizeClose(closeCode, closeReason);
          return;
        }

        if (opcode === 0x9) {
          // Ping -> reply with Pong
          if (readyState === 1) {
            try { socket.write(encodeWsFrame(0xa, payload)); } catch { /* ignore */ }
          }
          continue;
        }

        if (opcode === 0xa) {
          emit("pong");
          continue;
        }

        if (opcode === 0x0) {
          // Continuation frame
          if (fragOpcode === null) {
            ws.close(1002, "Unexpected continuation frame");
            return;
          }
          fragBytes += payload.length;
          if (fragBytes > maxPayload) {
            ws.close(1009, "Message too big");
            return;
          }
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            fragChunks = [];
            const kind = fragOpcode;
            fragOpcode = null;
            fragBytes = 0;
            emit("message", kind === 0x1 ? full.toString("utf8") : full);
          }
          continue;
        }

        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            emit("message", opcode === 0x1 ? payload.toString("utf8") : payload);
          } else {
            fragOpcode = opcode;
            fragChunks = [payload];
            fragBytes = payload.length;
          }
          continue;
        }

        ws.close(1003, "Unsupported opcode");
        return;
      }
    };

    socket.on("data", (chunk) => {
      buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
      processBuffer();
    });

    socket.on("error", (err) => {
      emit("error", err);
      finalizeClose(1006, "socket-error");
    });

    socket.on("close", () => {
      finalizeClose(1006, "socket-closed");
    });

    onConnection(ws, req);
    if (buffer.length > 0) processBuffer();
  });

  return { clients };
}

// ─── Tool Catalog, Resources & Prompts ──────────────────────────────────────

const t = (name, description, properties = {}, required = []) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required },
});

const TASK_ID = { type: ["string", "number"], description: "Task ID from list_tasks" };
const LINK_TYPE = {
  type: "string",
  enum: ["0", "1", "2", "3", "FS", "SS", "FF", "SF"],
  description: "Dependency type: '0'/'FS' (Finish-to-Start), '1'/'SS' (Start-to-Start), '2'/'FF' (Finish-to-Finish), '3'/'SF' (Start-to-Finish)",
};

const SERVER_NATIVE_TOOLS = [
  t(
    "list_connected_editors",
    "List every IGEV browser tab/session currently connected to this MCP server (showing editorId, primary status, taskCount, linkCount, zoomLevel, theme, locked, origin, tool count, and heartbeat latency).",
  ),
  t(
    "select_editor",
    "Bind the current MCP client session to a specific connected IGEV browser tab by editorId. Multiple parallel MCP clients can target different tabs simultaneously; set global=true to switch the default primary editor.",
    {
      editorId: { type: "string", description: "editorId from list_connected_editors" },
      global: { type: "boolean", description: "Also switch the global default primary editor (default false)" },
    },
    ["editorId"],
  ),
  t(
    "get_igev_reference",
    "Read the IGEV MCP API reference and examples (task schema, ISO dates, dependency types, batch_apply refs, zoom modes) — works even before a browser editor connects.",
    {
      topic: { type: "string", enum: ["all", "overview", "examples"], description: "Documentation section to return (default 'all')" },
    },
  ),
];

const EDITOR_STATIC_TOOLS = [
  // Inspection
  t("get_project_state", "Get a compact summary of the open IGEV project: taskCount, linkCount, zoomLevel, pxPerDay, theme, locked, snapEnabled, showGrid, search, and undo/redo availability."),
  t("list_tasks", "List all tasks in the Gantt chart (optionally filtered by parentId, type, or text search), including hierarchy depth, start_date, end_date, duration, progress (0..1), color, and parent."),
  t("get_task", "Get full details of a single task by ID, including its children IDs and incoming/outgoing dependency links.", { id: TASK_ID }, ["id"]),
  t("list_links", "List all dependency links with human-readable type labels (FS, SS, FF, SF), source, target, and color."),

  // Task CRUD & Hierarchy
  t("create_task", "Create a new task, summary project, or milestone diamond. Dates accept 'YYYY-MM-DD' or ISO timestamps. Milestones automatically use duration 0.", {
    text: { type: "string", description: "Task title (default 'New Task')" },
    start_date: { type: "string", description: "Start date ('YYYY-MM-DD' or ISO string; default today)" },
    end_date: { type: "string", description: "Optional end date (alternative to duration)" },
    duration: { type: "number", description: "Duration in days (0 for milestones; default 3 for tasks)" },
    progress: { type: "number", description: "Completion progress 0..1 (numbers >1 are normalized as percentage)" },
    type: { type: "string", enum: ["task", "project", "milestone"], description: "Element type (default 'task', or 'milestone' when duration is 0)" },
    parent: { type: ["string", "number"], description: "Parent task/project ID (0 or omit for root)" },
    color: { type: "string", description: "Bar hex color e.g. '#0284c7'" },
    textColor: { type: "string", description: "Label hex color e.g. '#ffffff'" },
    open: { type: "boolean", description: "Expand children in tree view (default true)" },
    index: { type: "number", description: "Optional insertion index within parent" },
  }),
  t("update_task", "Update fields on an existing task (text, start_date, end_date, duration, progress, type, parent, color, textColor, open).", {
    id: TASK_ID,
    text: { type: "string" },
    start_date: { type: "string" },
    end_date: { type: "string" },
    duration: { type: "number" },
    progress: { type: "number", description: "0..1 (or 0..100 percentage)" },
    type: { type: "string", enum: ["task", "project", "milestone"] },
    parent: { type: ["string", "number"] },
    color: { type: "string" },
    textColor: { type: "string" },
    open: { type: "boolean" },
  }, ["id"]),
  t("delete_task", "Delete a task (and its subtasks/links) from the Gantt chart.", { id: TASK_ID }, ["id"]),
  t("move_task", "Reorder or reparent a task within the tree.", {
    id: TASK_ID,
    index: { type: "number", description: "Target position index inside targetParent" },
    targetParent: { type: ["string", "number"], description: "Target parent ID (0 for root)" },
  }, ["id"]),
  t("shift_task", "Shift a task's start and end dates by a number of days (positive or negative), optionally shifting all its descendants as well.", {
    id: TASK_ID,
    days: { type: "number", description: "Number of days to shift (can be negative)" },
    includeChildren: { type: "boolean", description: "Also shift descendant tasks (default false)" },
  }, ["id", "days"]),
  t("batch_apply", "Execute multiple task and link operations (create, update, delete) in one atomic step. Supports temporary 'ref' strings on created tasks so subsequent tasks (parent) or links (source/target) in the same batch can reference newly created IDs.", {
    tasks: {
      type: "array",
      description: "Task operations: { op: 'create'|'update'|'delete', ref?, id?, text?, start_date?, end_date?, duration?, progress?, type?, parent?, color?, textColor?, open? }",
      items: { type: "object" },
    },
    links: {
      type: "array",
      description: "Link operations: { op: 'create'|'update'|'delete', id?, source?, target?, type?, color? }",
      items: { type: "object" },
    },
  }),

  // Dependency Links
  t("create_link", "Create a dependency link between two tasks. Supports all 4 types: 0/FS (Finish->Start), 1/SS (Start->Start), 2/FF (Finish->Finish), 3/SF (Start->Finish).", {
    source: { type: ["string", "number"], description: "Source (predecessor) task ID" },
    target: { type: ["string", "number"], description: "Target (successor) task ID" },
    type: LINK_TYPE,
    color: { type: "string", description: "Optional connector line color '#rrggbb'" },
  }, ["source", "target"]),
  t("update_link", "Update an existing dependency link's type or color.", {
    id: { type: ["string", "number"], description: "Link ID from list_links" },
    type: LINK_TYPE,
    color: { type: "string" },
  }, ["id"]),
  t("delete_link", "Delete a dependency link by ID.", {
    id: { type: ["string", "number"], description: "Link ID from list_links" },
  }, ["id"]),

  // Import / Export / Templates
  t("export_json", "Export the current project as standard IGEV JSON ({ data, links }) without triggering a file download."),
  t("import_json", "Load a Gantt JSON payload ({ data, links } or hierarchical TaskID/subtasks JSON) into the editor. By default replaces the current project (replace: true).", {
    data: { type: ["object", "array"], description: "IGEV/DHTMLX JSON ({ data, links }) or hierarchical task array" },
    replace: { type: "boolean", description: "Clear existing project before importing (default true)" },
  }, ["data"]),
  t("export_csv", "Export the current tasks as CSV text (returns the CSV string directly without triggering a download)."),
  t("load_sample_project", "Load the built-in Sample Project ('Product Launch Alpha' with 7 tasks/milestones and 5 dependencies)."),
  t("clear_project", "Clear all tasks and links from the canvas. Requires confirm: true.", {
    confirm: { type: "boolean", description: "Must be true to clear all tasks and links" },
  }, ["confirm"]),

  // History
  t("undo", "Undo the last workspace change."),
  t("redo", "Redo a previously undone workspace change."),

  // Navigation / Zoom / View Controls
  t("set_zoom", "Set the timeline zoom seamlessly by discrete level name (decade, multi-year, year, quarter, month, week, day, 6-hour, hour, 15-min, 5-min, minute) or continuous pxPerDay.", {
    level: { type: "string", enum: ["decade", "multi-year", "year", "quarter", "month", "week", "day", "6-hour", "hour", "15-min", "5-min", "minute"] },
    pxPerDay: { type: "number", description: "Exact continuous pixels per day (overrides level if provided)" },
    centerDate: { type: "string", description: "Optional ISO/YYYY-MM-DD date to keep centered" },
  }),
  t("jump_to_today", "Center the timeline viewport on Today."),
  t("jump_to_task", "Scroll the viewport to bring a specific task into view.", { id: TASK_ID }, ["id"]),
  t("scroll_to_date", "Scroll the timeline viewport to a specific date.", { date: { type: "string", description: "Target date ('YYYY-MM-DD' or ISO)" } }, ["date"]),
  t("set_search", "Set or clear the live task search filter.", { query: { type: "string", description: "Search substring (empty string clears filter)" } }, ["query"]),
  t("set_theme", "Switch the editor's color theme.", { theme: { type: "string", enum: ["light", "void", "amber", "matrix", "dark-studio"] } }, ["theme"]),
  t("set_lock", "Enable or disable Read-Only Presentation Lock mode.", { locked: { type: "boolean", description: "true to lock, false to unlock (omit to toggle)" } }),
  t("set_snap", "Enable or disable timeline grid snapping (magnetism).", { enabled: { type: "boolean", description: "true/false (omit to toggle)" } }),
  t("set_grid", "Show or hide the left task tree panel.", { visible: { type: "boolean", description: "true/false (omit to toggle)" } }),
];

function mergeWithServerNativeTools(list) {
  const seen = new Set();
  const out = [];
  for (const tool of list) {
    if (!tool || !tool.name || seen.has(tool.name)) continue;
    seen.add(tool.name);
    out.push(tool);
  }
  for (const nt of SERVER_NATIVE_TOOLS) {
    if (!seen.has(nt.name)) {
      seen.add(nt.name);
      out.push(nt);
    }
  }
  return out;
}

const STATIC_TOOLS = mergeWithServerNativeTools(EDITOR_STATIC_TOOLS);

const DOC_RESOURCES = [
  {
    uri: "igev://docs/overview",
    name: "IGEV MCP Overview",
    title: "IGEV Gantt Editor MCP Reference",
    description: "Task schema, ISO date conventions, dependency types, continuous zoom tiers, and lock behavior.",
    mimeType: "text/markdown",
    text: `# IGEV MCP Server Overview

IGEV (Intuitive Gantt Editor & Viewer) exposes a live WebSocket-bridged MCP surface on \`http://127.0.0.1:${PORT}/mcp\`.

## Task Schema
- \`id\`: string or number
- \`text\`: task name
- \`start_date\`: \`"YYYY-MM-DD"\` or full ISO string (local midnight is used for \`YYYY-MM-DD\`)
- \`duration\`: integer/number days (\`0\` for milestones)
- \`progress\`: \`0..1\` float (values \`> 1\` passed to \`create_task\`/\`update_task\` are treated as \`0..100%\`)
- \`type\`: \`"task"\` | \`"project"\` | \`"milestone"\`
- \`parent\`: parent task ID (\`0\` for top-level)
- \`color\` / \`textColor\`: CSS hex colors (e.g. \`"#0284c7"\`)

## Dependency Link Types
- \`"0"\` / \`"FS"\`: Finish-to-Start (default)
- \`"1"\` / \`"SS"\`: Start-to-Start
- \`"2"\` / \`"FF"\`: Finish-to-Finish
- \`"3"\` / \`"SF"\`: Start-to-Finish

## Continuous Zoom Tiers
\`decade\`, \`multi-year\`, \`year\`, \`quarter\`, \`month\`, \`week\`, \`day\`, \`6-hour\`, \`hour\`, \`15-min\`, \`5-min\`, \`minute\`, or arbitrary \`pxPerDay\`.

## Read-Only Lock Mode
When \`locked\` is \`true\`, mutating tools reject with an error until \`set_lock({ locked: false })\` is called.
`,
  },
  {
    uri: "igev://docs/examples",
    name: "IGEV MCP Examples",
    title: "IGEV Roadmap & Batch Creation Examples",
    description: "Examples for building multi-phase roadmaps atomically using batch_apply and temporary refs.",
    mimeType: "text/markdown",
    text: `# IGEV MCP Tool Examples

## Build a Project Roadmap in One Atomic Call (\`batch_apply\`)
\`\`\`json
{
  "tasks": [
    { "op": "create", "ref": "phase1", "text": "Phase 1: Foundation", "type": "project", "start_date": "2026-12-01", "duration": 14 },
    { "op": "create", "ref": "t1", "text": "Architecture Spec", "parent": "phase1", "start_date": "2026-12-01", "duration": 5, "progress": 1 },
    { "op": "create", "ref": "t2", "text": "Core Implementation", "parent": "phase1", "start_date": "2026-12-06", "duration": 8, "progress": 0.4 },
    { "op": "create", "ref": "m1", "text": "Alpha Milestone", "type": "milestone", "parent": "phase1", "start_date": "2026-12-14", "duration": 0 }
  ],
  "links": [
    { "op": "create", "source": "t1", "target": "t2", "type": "FS" },
    { "op": "create", "source": "t2", "target": "m1", "type": "FS" }
  ]
}
\`\`\`

## Inspect & Navigate
1. Call \`get_project_state\` or \`list_tasks\` first to inspect the current roadmap.
2. Call \`set_zoom({ level: "week" })\` and \`jump_to_task({ id: "..." })\` to frame your changes.
3. Call \`export_json\` or \`export_csv\` to serialize the roadmap cleanly.
`,
  },
];

function getIgevReferenceText(topic) {
  const q = String(topic ?? "all").trim().toLowerCase();
  if (!q || q === "all") {
    return DOC_RESOURCES.map((r) => `<!-- ${r.uri} -->\n${r.text}`).join("\n\n---\n\n");
  }
  const hit = DOC_RESOURCES.find(
    (r) =>
      r.uri.toLowerCase() === q ||
      r.uri.toLowerCase().endsWith(`/${q}`) ||
      r.name.toLowerCase().includes(q),
  );
  return hit ? hit.text : DOC_RESOURCES.map((r) => `<!-- ${r.uri} -->\n${r.text}`).join("\n\n---\n\n");
}

// ─── Multi-editor bridge state & reconnect grace buffer ─────────────────────

const editors = new Map();
let activeEditorId = null;
let preferredPrimaryId = null;
let lastDisconnectedAt = 0;
let lastDisconnectReason = "never-connected";
const reconnectWaiters = [];
const pending = new Map();
const sessions = new Set();
const sessionSelectedEditor = new Map();
let everHadEditor = false;
let idleExitTimer = null;

function cancelIdleExit() {
  if (idleExitTimer !== null) {
    clearTimeout(idleExitTimer);
    idleExitTimer = null;
  }
}

function scheduleIdleExitIfEmpty() {
  if (EXIT_WHEN_IDLE_MS <= 0 || !everHadEditor) return;
  if (listOpenEditors().length > 0) return;
  cancelIdleExit();
  idleExitTimer = setTimeout(() => {
    idleExitTimer = null;
    if (listOpenEditors().length === 0) {
      log(`no editors connected for ${EXIT_WHEN_IDLE_MS}ms — exiting cleanly`);
      process.exit(0);
    }
  }, EXIT_WHEN_IDLE_MS);
  idleExitTimer.unref?.();
}

function safeSend(ws, obj) {
  try {
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  } catch { /* ignore */ }
}

function isSocketOpen(ws) {
  return !!ws && ws.readyState === ws.OPEN;
}

function listOpenEditors() {
  const out = [];
  for (const rec of editors.values()) {
    if (isSocketOpen(rec.ws)) out.push(rec);
  }
  return out;
}

class RpcError extends Error {
  constructor(code, message, id = null) {
    super(message);
    this.code = code;
    this.id = id;
  }
}

function resolveEditorSession(targetRef, mcpSessionId) {
  const open = listOpenEditors();
  if (open.length === 0) return null;
  if (targetRef && typeof targetRef === "string" && targetRef.trim() !== "") {
    const q = targetRef.trim();
    const byId = open.find((r) => r.editorId === q);
    if (byId) return byId;
    return null;
  }
  if (mcpSessionId) {
    const boundId = sessionSelectedEditor.get(mcpSessionId);
    if (boundId) {
      const bound = editors.get(boundId);
      if (bound && isSocketOpen(bound.ws)) return bound;
    }
  }
  if (activeEditorId) {
    const active = editors.get(activeEditorId);
    if (active && isSocketOpen(active.ws)) return active;
  }
  open.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  return open[0];
}

function inReconnectGrace() {
  if (RECONNECT_GRACE_MS <= 0 || lastDisconnectedAt <= 0) return false;
  const budget =
    lastDisconnectReason === "page-reload"
      ? Math.max(RECONNECT_GRACE_MS, 10_000)
      : RECONNECT_GRACE_MS;
  return Date.now() - lastDisconnectedAt < budget;
}

function flushReconnectWaiters() {
  if (reconnectWaiters.length === 0) return;
  for (let i = reconnectWaiters.length - 1; i >= 0; i--) {
    const w = reconnectWaiters[i];
    const ed = resolveEditorSession(w.targetEditorId);
    if (ed) {
      reconnectWaiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(ed);
    }
  }
}

function waitForReconnectEditor(targetEditorId, rpcId, mcpSessionId) {
  const ed = resolveEditorSession(targetEditorId, mcpSessionId);
  if (ed) return Promise.resolve(ed);
  if (targetEditorId && listOpenEditors().length > 0) {
    return Promise.reject(
      new RpcError(
        -32002,
        `Requested editor "${targetEditorId}" is not connected — call list_connected_editors to see active tabs.`,
        rpcId,
      ),
    );
  }
  if (!inReconnectGrace()) {
    return Promise.reject(
      new RpcError(
        -32002,
        `IGEV editor not connected (${lastDisconnectReason ?? "not-connected"}). Open IGEV in a browser with MCP enabled.`,
        rpcId,
      ),
    );
  }
  const budget =
    lastDisconnectReason === "page-reload"
      ? Math.max(RECONNECT_GRACE_MS, 10_000)
      : RECONNECT_GRACE_MS;
  const remaining = Math.max(500, budget - (Date.now() - lastDisconnectedAt));
  return new Promise((resolve, reject) => {
    const waiter = { targetEditorId, resolve, reject, timer: null };
    waiter.timer = setTimeout(() => {
      const idx = reconnectWaiters.indexOf(waiter);
      if (idx >= 0) reconnectWaiters.splice(idx, 1);
      reject(
        new RpcError(
          -32002,
          `IGEV editor still reconnecting after ${remaining}ms (${lastDisconnectReason ?? "reconnecting"}). Check GET /health or retry shortly.`,
          rpcId,
        ),
      );
    }, remaining);
    reconnectWaiters.push(waiter);
  });
}

function toolCatalog(targetEditorId, mcpSessionId) {
  const ed = resolveEditorSession(targetEditorId, mcpSessionId);
  if (ed && Array.isArray(ed.catalog) && ed.catalog.length > 0) {
    return mergeWithServerNativeTools(ed.catalog);
  }
  return STATIC_TOOLS;
}

function summarizeEditorSession(rec) {
  return {
    editorId: rec.editorId,
    isPrimary: rec.editorId === activeEditorId,
    app: rec.info?.app ?? "igev",
    version: rec.info?.version ?? "2.5",
    taskCount: rec.info?.taskCount ?? 0,
    linkCount: rec.info?.linkCount ?? 0,
    zoomLevel: rec.info?.zoomLevel ?? null,
    pxPerDay: rec.info?.pxPerDay ?? null,
    theme: rec.info?.theme ?? null,
    locked: rec.info?.locked ?? false,
    origin: rec.info?.origin ?? null,
    tools: Array.isArray(rec.catalog) ? rec.catalog.length : 0,
    connectedAt: rec.connectedAt,
    lastSeenAgoMs: Math.max(0, Date.now() - rec.lastSeenAt),
  };
}

async function callEditorTool(id, name, args, mcpSessionId) {
  const targetEditorId = typeof args?.editorId === "string" && args.editorId.trim() ? args.editorId.trim() : undefined;
  const target = await waitForReconnectEditor(targetEditorId, id, mcpSessionId);
  const catalogDef = toolCatalog(target.editorId, mcpSessionId).find((td) => td && td.name === name);
  const forwardedArgs = { ...(args ?? {}) };
  if (targetEditorId && !(catalogDef?.inputSchema?.properties && "editorId" in catalogDef.inputSchema.properties)) {
    delete forwardedArgs.editorId;
  }
  return new Promise((resolve, reject) => {
    if (!isSocketOpen(target.ws)) {
      reject(new RpcError(-32002, "IGEV editor socket closed before forwarding tool call", id));
      return;
    }
    const callId = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(callId);
      reject(new RpcError(-32000, "Editor timed out", id));
    }, TOOL_CALL_TIMEOUT_MS);
    pending.set(callId, { ws: target.ws, resolve, reject, timer });
    safeSend(target.ws, { type: "tool_call", id: callId, name, arguments: forwardedArgs });
    log(`tool_call ${name} (${callId.slice(0, 8)}) -> editor=${target.editorId}`);
  });
}

function handleServerNativeTool(name, args, sessionId) {
  if (name === "list_connected_editors") {
    const open = listOpenEditors();
    return {
      activeEditorId: resolveEditorSession(undefined, sessionId)?.editorId ?? null,
      sessionSelectedEditorId: sessionId ? (sessionSelectedEditor.get(sessionId) ?? null) : null,
      globalPrimaryEditorId: activeEditorId,
      connectedCount: open.length,
      editors: open.map(summarizeEditorSession),
      disconnectReason: open.length > 0 ? null : lastDisconnectReason,
    };
  }
  if (name === "select_editor") {
    const ref = String(args?.editorId ?? "").trim();
    if (!ref) throw new RpcError(-32602, "select_editor requires 'editorId'.");
    const match = resolveEditorSession(ref, sessionId);
    if (!match) {
      throw new RpcError(-32602, `No connected editor matching "${ref}". Call list_connected_editors first.`);
    }
    if (sessionId) {
      sessionSelectedEditor.set(sessionId, match.editorId);
    }
    const primaryOpen = activeEditorId ? editors.get(activeEditorId) : null;
    if (args?.global === true || !sessionId || !primaryOpen || !isSocketOpen(primaryOpen.ws)) {
      activeEditorId = match.editorId;
      preferredPrimaryId = match.editorId;
    }
    return {
      ok: true,
      scopedToSession: Boolean(sessionId && args?.global !== true),
      sessionId: sessionId ?? null,
      activeEditorId: match.editorId,
      globalPrimaryEditorId: activeEditorId,
      editor: summarizeEditorSession(match),
    };
  }
  if (name === "get_igev_reference") {
    return getIgevReferenceText(args?.topic);
  }
  return null;
}

// ─── JSON-RPC 2.0 Router ────────────────────────────────────────────────────

async function handleRpcMessage(msg, sessionId) {
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
    throw new RpcError(-32600, "Invalid Request — expected a JSON-RPC 2.0 object with a 'method'", msg?.id ?? null);
  }
  const id = msg.id ?? null;
  const isNotification = msg.id === undefined || msg.id === null;
  const method = msg.method;
  const params = (msg.params && typeof msg.params === "object") ? msg.params : {};

  const respond = (result) => (isNotification ? null : { jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize": {
      const clientProto = typeof params.protocolVersion === "string" ? params.protocolVersion : null;
      sessions.add(sessionId);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: clientProto && /^20\d\d-/.test(clientProto) ? clientProto : PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: "igev-mcp-server", version: "1.0.0" },
          instructions:
            "Drives the live IGEV Gantt Chart Editor & Viewer. Read `igev://docs/overview` or call `get_igev_reference`, inspect with `get_project_state` / `list_tasks` / `list_links`, and build or edit roadmaps with `create_task`, `update_task`, `batch_apply`, `create_link`, and view controls.",
        },
      };
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return respond({});
    case "tools/list":
      return respond({ tools: toolCatalog(undefined, sessionId) });
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : null;
      if (!name) throw new RpcError(-32602, "tools/call needs a tool 'name'", id);
      const args = (params.arguments && typeof params.arguments === "object") ? params.arguments : {};
      if (name === "list_connected_editors" || name === "select_editor" || name === "get_igev_reference") {
        const nativeRes = handleServerNativeTool(name, args, sessionId);
        return respond({
          content: [{ type: "text", text: typeof nativeRes === "string" ? nativeRes : JSON.stringify(nativeRes, null, 2) }],
        });
      }
      const targetEditorId = typeof args.editorId === "string" ? args.editorId : undefined;
      const known = toolCatalog(targetEditorId, sessionId).some((td) => td && td.name === name);
      if (!known) {
        throw new RpcError(-32602, `Unknown tool "${name}" — call tools/list for the catalog`, id);
      }
      const res = await callEditorTool(id, name, args, sessionId);
      if (res && typeof res === "object" && Array.isArray(res.content)) {
        return respond(res);
      }
      return respond({ content: [{ type: "text", text: typeof res === "string" ? res : JSON.stringify(res, null, 2) }] });
    }
    case "resources/list":
      return respond({
        resources: DOC_RESOURCES.map(({ uri, name, title, description, mimeType }) => ({
          uri,
          name,
          title,
          description,
          mimeType,
        })),
      });
    case "resources/read": {
      const uri = typeof params.uri === "string" ? params.uri.trim() : "";
      const doc = DOC_RESOURCES.find((r) => r.uri === uri);
      if (!doc) {
        throw new RpcError(-32602, `Unknown resource URI "${uri}". Available: ${DOC_RESOURCES.map((r) => r.uri).join(", ")}`, id);
      }
      return respond({
        contents: [{ uri: doc.uri, mimeType: doc.mimeType || "text/markdown", text: doc.text }],
      });
    }
    case "prompts/list":
      return respond({
        prompts: [
          {
            name: "roadmap-quickstart",
            title: "IGEV Roadmap Quickstart",
            description: "Quickstart guide with IGEV task fields, dependency types, and batch_apply patterns.",
            arguments: [{ name: "goal", description: "Roadmap or scheduling goal", required: false }],
          },
        ],
      });
    case "prompts/get": {
      const pName = typeof params.name === "string" ? params.name : "";
      if (pName !== "roadmap-quickstart") {
        throw new RpcError(-32602, `Unknown prompt "${pName}"`, id);
      }
      const goal = typeof params.arguments?.goal === "string" && params.arguments.goal.trim()
        ? `\n\nGoal: ${params.arguments.goal.trim()}`
        : "";
      return respond({
        description: "IGEV Gantt roadmap quickstart context",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `${getIgevReferenceText("all")}${goal}`,
            },
          },
        ],
      });
    }
    default:
      if (isNotification) return null;
      throw new RpcError(-32601, `Method not found: ${method}`, id);
  }
}

// ─── HTTP Plumbing ──────────────────────────────────────────────────────────

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, mcp-session-id, X-Requested-With",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

function writeJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    ...CORS_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function authorized(req, url) {
  if (!TOKEN) return true;
  const auth = req.headers.authorization || "";
  if (auth === `Bearer ${TOKEN}`) return true;
  if (url.searchParams.get("token") === TOKEN) return true;
  return false;
}

function readBody(req, limit = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, { Allow: "GET, POST, DELETE, OPTIONS", ...CORS_HEADERS });
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      const primary = resolveEditorSession();
      const openList = listOpenEditors().map(summarizeEditorSession);
      const status = primary ? "connected" : (inReconnectGrace() ? "reconnecting" : "not-connected");
      writeJson(res, 200, {
        ok: true,
        editor: status,
        activeEditorId: primary?.editorId ?? null,
        connectedEditors: openList.length,
        taskCount: primary?.info?.taskCount ?? null,
        linkCount: primary?.info?.linkCount ?? null,
        zoomLevel: primary?.info?.zoomLevel ?? null,
        theme: primary?.info?.theme ?? null,
        locked: primary?.info?.locked ?? null,
        tools: toolCatalog().length,
        resources: DOC_RESOURCES.length,
        editors: openList,
        service: "igev-mcp-server",
        version: "1.0.0",
      });
      return;
    }

    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      if (req.method === "GET") {
        res.writeHead(405, { Allow: "POST, DELETE, OPTIONS", ...CORS_HEADERS });
        res.end("Method Not Allowed — POST JSON-RPC messages to /mcp");
        return;
      }
      if (req.method === "DELETE") {
        const sid = req.headers["mcp-session-id"];
        if (typeof sid === "string" && sid) {
          sessions.delete(sid);
          sessionSelectedEditor.delete(sid);
        }
        writeJson(res, 200, { ok: true });
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { Allow: "POST, DELETE, OPTIONS", ...CORS_HEADERS });
        res.end();
        return;
      }
      if (!authorized(req, url)) {
        writeJson(res, 401, { error: "Unauthorized — pass ?token=... or Authorization: Bearer ..." });
        return;
      }

      const raw = await readBody(req);
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error — body is not valid JSON" } });
        return;
      }

      const sessionIdHeader = req.headers["mcp-session-id"];
      const sessionId = (typeof sessionIdHeader === "string" && sessionIdHeader) || randomUUID();
      if (typeof sessionIdHeader === "string" && sessionIdHeader && !sessions.has(sessionIdHeader)) {
        writeJson(res, 404, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session not found — re-initialize" } });
        return;
      }

      const wantsSse = String(req.headers.accept || "").includes("text/event-stream");
      const isBatch = Array.isArray(parsed);
      const messages = isBatch ? parsed : [parsed];
      const responses = [];
      let openedSession = false;

      for (const m of messages) {
        try {
          const r = await handleRpcMessage(m, sessionId);
          if (m && m.method === "initialize" && r && r.result) openedSession = true;
          if (r) responses.push(r);
        } catch (e) {
          if (e instanceof RpcError) {
            responses.push({ jsonrpc: "2.0", id: e.id ?? null, error: { code: e.code, message: e.message } });
          } else {
            responses.push({ jsonrpc: "2.0", id: (m && m.id) ?? null, error: { code: -32603, message: `Internal error: ${e instanceof Error ? e.message : String(e)}` } });
          }
        }
      }

      const extra = openedSession ? { "Mcp-Session-Id": sessionId } : {};

      if (responses.length === 0) {
        res.writeHead(202, { ...CORS_HEADERS, ...extra });
        res.end();
        return;
      }

      const payload = isBatch ? responses : responses[0];
      if (wantsSse) {
        const body = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", ...CORS_HEADERS, ...extra });
        res.end(body);
      } else {
        writeJson(res, 200, payload, extra);
      }
      return;
    }

    writeJson(res, 404, { error: "Not found — try POST /mcp or GET /health" });
  } catch (e) {
    log("HTTP error:", e instanceof Error ? e.message : e);
    try { writeJson(res, 500, { error: "Internal server error" }); } catch { /* ignore */ }
  }
});

// ─── WebSocket Editor Bridge (/ws) ──────────────────────────────────────────

const wss = attachWebSocketServer(server, "/ws", WS_MAX_PAYLOAD, (ws, req) => {
  const url = new URL(req.url || "/ws", `http://${req.headers.host || "localhost"}`);
  if (TOKEN && url.searchParams.get("token") !== TOKEN) {
    safeSend(ws, { type: "error", error: "Unauthorized — pass ?token=<shared secret> on /ws" });
    ws.close(4401, "unauthorized");
    return;
  }

  const state = { registered: false, editorId: null };

  ws.on("pong", () => {
    if (state.editorId) {
      const rec = editors.get(state.editorId);
      if (rec && rec.ws === ws) rec.lastSeenAt = Date.now();
    }
  });

  ws.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "register") {
      const rawId = typeof msg.editorId === "string"
        ? msg.editorId.trim()
        : (typeof msg.info?.editorId === "string" ? msg.info.editorId.trim() : "");
      const editorId = (rawId || randomUUID()).slice(0, 80);
      const now = Date.now();

      const existingSame = editors.get(editorId);
      if (existingSame && existingSame.ws !== ws) {
        safeSend(existingSame.ws, { type: "replaced", reason: "reconnected" });
        try { if (isSocketOpen(existingSame.ws)) existingSame.ws.close(1000, "reconnected"); } catch { /* ignore */ }
      }

      const currentPrimary = activeEditorId ? editors.get(activeEditorId) : null;
      const otherPrimaryAlive = currentPrimary && currentPrimary.editorId !== editorId && isSocketOpen(currentPrimary.ws);
      const shouldBecomePrimary =
        !otherPrimaryAlive ||
        (preferredPrimaryId === editorId && (!currentPrimary || currentPrimary.editorId !== editorId));

      const rec = {
        editorId,
        ws,
        sessionId: randomUUID(),
        info: { ...(msg.info ?? {}), editorId },
        catalog: [],
        connectedAt: now,
        lastSeenAt: now,
      };
      editors.set(editorId, rec);
      state.registered = true;
      state.editorId = editorId;
      everHadEditor = true;
      cancelIdleExit();

      if (shouldBecomePrimary) {
        activeEditorId = editorId;
        preferredPrimaryId = editorId;
        lastDisconnectReason = null;
      }

      const isPrimary = activeEditorId === editorId;
      safeSend(ws, {
        type: "registered",
        sessionId: rec.sessionId,
        editorId,
        isPrimary,
        activeEditorId,
        ...(!isPrimary ? { warning: `Registered as secondary editor (${editorId}); primary remains "${activeEditorId}".` } : {}),
      });
      log(`editor registered: id=${editorId} primary=${isPrimary} (tasks=${rec.info?.taskCount ?? 0} zoom=${rec.info?.zoomLevel ?? "-"})`);
      flushReconnectWaiters();
      return;
    }

    if (msg.type === "catalog") {
      const rec = state.editorId ? editors.get(state.editorId) : null;
      if (!state.registered || !rec || rec.ws !== ws) return;
      rec.catalog = Array.isArray(msg.tools) ? msg.tools : [];
      rec.lastSeenAt = Date.now();
      log(`editor catalog updated (${rec.editorId}): ${rec.catalog.length} tools`);
      flushReconnectWaiters();
      return;
    }

    if (msg.type === "status_update") {
      const rec = state.editorId ? editors.get(state.editorId) : null;
      if (!state.registered || !rec || rec.ws !== ws) return;
      if (msg.info && typeof msg.info === "object") {
        rec.info = { ...rec.info, ...msg.info, editorId: rec.editorId };
      }
      rec.lastSeenAt = Date.now();
      return;
    }

    if (msg.type === "disconnect_hint") {
      lastDisconnectReason = typeof msg.reason === "string" && msg.reason.trim() ? msg.reason.trim() : "reconnecting";
      lastDisconnectedAt = Date.now();
      return;
    }

    if (msg.type === "tool_result") {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (state.editorId) {
        const rec = editors.get(state.editorId);
        if (rec) rec.lastSeenAt = Date.now();
      }
      if (msg.ok) {
        entry.resolve(msg.result ?? { content: [{ type: "text", text: "" }] });
      } else {
        entry.resolve({ content: [{ type: "text", text: String(msg.error ?? "Tool execution failed") }], isError: true });
      }
    }
  });

  ws.on("close", (_code, reasonBuf) => {
    const closeReason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString("utf8").trim() : String(reasonBuf ?? "").trim();
    const rec = state.editorId ? editors.get(state.editorId) : null;
    if (rec && rec.ws === ws) {
      editors.delete(rec.editorId);
      const wasPrimary = activeEditorId === rec.editorId;
      log(`editor disconnected: id=${rec.editorId} primary=${wasPrimary}${closeReason ? ` (${closeReason})` : ""}`);
      if (wasPrimary) {
        const hintAge = lastDisconnectedAt > 0 ? Date.now() - lastDisconnectedAt : Infinity;
        lastDisconnectedAt = Date.now();
        if (!lastDisconnectReason || hintAge > 5000) {
          lastDisconnectReason = closeReason || "connection-lost";
        } else if (closeReason && !["page-reload", "user-disabled"].includes(lastDisconnectReason)) {
          lastDisconnectReason = closeReason;
        }
        const reloading = lastDisconnectReason === "page-reload";
        const nextOpen = !reloading ? listOpenEditors()[0] : null;
        activeEditorId = nextOpen ? nextOpen.editorId : null;
      }
      for (const [callId, entry] of pending) {
        if (entry.ws === ws) {
          clearTimeout(entry.timer);
          entry.reject(new RpcError(-32002, `IGEV editor disconnected (${closeReason || lastDisconnectReason || "connection-lost"})`));
          pending.delete(callId);
        }
      }
      scheduleIdleExitIfEmpty();
    }
  });

  ws.on("error", () => { /* close follows */ });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.readyState === ws.OPEN) {
      try { ws.ping(); } catch { /* ignore */ }
    }
  }
}, HEARTBEAT_MS);
heartbeat.unref?.();

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : PORT;
  log(`listening on http://${HOST}:${actualPort}`);
  log(`MCP endpoint:  http://localhost:${actualPort}/mcp`);
  log(`editor bridge: ws://localhost:${actualPort}/ws`);
  log(`static catalog: ${STATIC_TOOLS.length} tools (${DOC_RESOURCES.length} doc resources)`);
  if (TOKEN) log("token protection: ON"); else log("token protection: off (local only)");
});

process.on("SIGINT", () => { log("shutting down"); process.exit(0); });
process.on("SIGTERM", () => { log("shutting down"); process.exit(0); });
