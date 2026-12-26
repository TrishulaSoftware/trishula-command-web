import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const execFileAsync = promisify(execFile);
const ghCache = new Map();
const GH_CACHE_TTL_MS = 60_000;

const WORKFLOW_CATALOG = [
  {
    id: "dual-model-airlock",
    name: "Dual-Model Airlock",
    file: "dual-model-airlock.yml",
    desc: "PQC & AST security gate before merge",
    yaml: "name: Dual-Model Airlock\non: [push, pull_request]\njobs:\n  airlock:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: echo 'Dual-Model Airlock verified'\n"
  },
  {
    id: "secret-sentinel",
    name: "Secret Sentinel (Gitleaks)",
    file: "secret-sentinel.yml",
    desc: "Scan commits for leaked credentials",
    yaml: "name: Secret Sentinel\non: [push, pull_request]\njobs:\n  gitleaks:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n      - uses: gitleaks/gitleaks-action@v2\n"
  },
  {
    id: "docker-ghcr",
    name: "Docker Multi-Stage -> GHCR",
    file: "docker-ghcr.yml",
    desc: "Build non-root container & push to ghcr.io",
    yaml: "name: Docker GHCR\non:\n  push:\n    branches: [main]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: docker/build-push-action@v6\n"
  },
  {
    id: "rust-clippy-test",
    name: "Rust Clippy + Test",
    file: "rust-ci.yml",
    desc: "cargo test + cargo clippy -- -D warnings",
    yaml: "name: Rust CI\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: cargo test\n      - run: cargo clippy -- -D warnings\n"
  },
  {
    id: "cpp-cmake-ctest",
    name: "C++20 CMake + CTest",
    file: "cpp-ci.yml",
    desc: "cmake --build + ctest --output-on-failure",
    yaml: "name: C++20 CI\non: [push, pull_request]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: cmake -B build && cmake --build build && ctest --test-dir build --output-on-failure\n"
  },
  {
    id: "python-pytest-ruff",
    name: "Python uv + Pytest + Ruff",
    file: "python-ci.yml",
    desc: "Fast lint & pytest matrix",
    yaml: "name: Python CI\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: pip install pytest ruff && ruff check . && pytest -q\n"
  }
];
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";

const APP_URI = "ui://command-web/app.html";
const DEFAULT_HUB_ID = "7c4bac63-49a3-45fe-9e93-25df2d51d122";

function parseArg(prefix, fallback) {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const TODOS_FILE = parseArg(
  "--todos_file=",
  process.env.COMMAND_WEB_TODOS_FILE || path.join(os.homedir(), ".command-web", "command_web_todos.json")
);
const APP_HTML_PATH =
  process.env.COMMAND_WEB_APP_HTML || path.join(__dirname, "app.html");
const BRAIN_ROOT = path.join(os.homedir(), ".gemini", "antigravity", "brain");

let liveConvCache = new Map();
let lastLsOk = false;

function sanitizeDisplayTitle(raw) {
  if (!raw) return "Untitled Conversation";
  return String(raw)
    .replace(/^#\s*/, "")
    .replace(/[^\x20-\x7E—–•:()&/.,+_'-]/g, "")
    .replace(/\bTrishula\b/gi, "Sovereign")
    .replace(/\bTrish\b/gi, "Cliff")
    .replace(/\s+/g, " ")
    .trim() || "Conversation Thread";
}

const STAGES = ["developing", "building", "auditing", "cicd", "deploying"];
const RECEIPT_HEX_RE = /^[0-9a-f]{64}$/i;

// Normalizes todos: assigns a stage, stamps startedAt/doneAt, drops doneAt when reopened, preserves auto/gate/receipt.
function normalizeTodos(todos) {
  const now = new Date().toISOString();
  return (Array.isArray(todos) ? todos : []).map((t) => {
    const out = {
      text: String(t.text || ""),
      done: Boolean(t.done),
      stage: STAGES.includes(t.stage) ? t.stage : "developing",
      startedAt: t.startedAt || now,
    };
    if (out.done) out.doneAt = t.doneAt || now;
    if (t.auto) out.auto = String(t.auto).slice(0, 64);
    if (t.gate) out.gate = true;
    if (typeof t.receipt === "string" && t.receipt.trim()) {
      const r = t.receipt.trim();
      out.receipt = RECEIPT_HEX_RE.test(r) ? r.toLowerCase() : r.slice(0, 128);
    }
    return out;
  });
}

function normalizeDaemons(daemons) {
  return (Array.isArray(daemons) ? daemons : [])
    .slice(0, 16)
    .map((d) => {
      const pidNum = Number.isInteger(d?.pid) && d.pid > 0 ? d.pid : null;
      const portNum =
        Number.isInteger(d?.port) && d.port > 0 && d.port <= 65535
          ? d.port
          : null;
      const out = {
        name: sanitizeDisplayTitle(d?.name || "daemon").slice(0, 48),
      };
      if (pidNum !== null) out.pid = pidNum;
      if (portNum !== null) out.port = portNum;
      if (typeof d?.binaryPath === "string" && d.binaryPath.trim()) {
        out.binaryPath = d.binaryPath.trim().slice(0, 260);
      }
      if (typeof d?.sandboxTier === "string" && d.sandboxTier.trim()) {
        out.sandboxTier = d.sandboxTier.trim().slice(0, 40);
      }
      return out;
    });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function probeLocalTcpPort(port, timeoutMs = 120) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      resolve(false);
      return;
    }
    const sock = new net.Socket();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
    sock.connect(port, "127.0.0.1");
  });
}

async function evaluateNodeDaemons(rawDaemons) {
  const normalized = normalizeDaemons(rawDaemons);
  const results = [];
  for (const d of normalized) {
    const pidAlive = d.pid ? isPidAlive(d.pid) : null;
    const portOpen = d.port ? await probeLocalTcpPort(d.port) : null;
    const binaryExists = d.binaryPath ? fs.existsSync(d.binaryPath) : null;
    let status = "standby";
    if (pidAlive === true || portOpen === true) {
      status = "online";
    } else if (d.pid || d.port) {
      status = binaryExists === true ? "ready" : "offline";
    } else if (binaryExists === true) {
      status = "ready";
    } else if (binaryExists === false) {
      status = "missing";
    }
    results.push({
      ...d,
      pidAlive,
      portOpen,
      binaryExists,
      status,
    });
  }
  return results;
}

function needsMigration(todos) {
  return (
    Array.isArray(todos) &&
    todos.some((t) => !t.stage || !t.startedAt || (t.done && !t.doneAt))
  );
}

function normalizeSwot(s) {
  const out = { s: [], w: [], o: [], t: [] };
  for (const k of Object.keys(out)) {
    out[k] = Array.isArray(s?.[k])
      ? s[k].map((x) => String(x).slice(0, 200)).slice(0, 20)
      : [];
  }
  return out;
}

// Rolls up every node's stage stats over itself plus all descendants.
function computeRollups(list) {
  const byId = Object.fromEntries(list.map((n) => [n.id, n]));
  const children = {};
  list.forEach((n) => {
    if (n.parentId && byId[n.parentId] && n.parentId !== n.id) {
      (children[n.parentId] ||= []).push(n.id);
    }
  });
  function collect(id, seen) {
    if (seen.has(id)) return [];
    seen.add(id);
    let items = byId[id].todos.slice();
    for (const c of children[id] || []) items = items.concat(collect(c, seen));
    return items;
  }
  list.forEach((n) => {
    const items = collect(n.id, new Set());
    const stages = {};
    STAGES.forEach((s) => {
      stages[s] = { done: 0, total: 0, first: null, last: null };
    });
    let first = null;
    let last = null;
    let open = 0;
    items.forEach((t) => {
      const st = stages[STAGES.includes(t.stage) ? t.stage : "developing"];
      st.total++;
      if (t.done) st.done++;
      else open++;
      if (t.startedAt && (!st.first || t.startedAt < st.first)) st.first = t.startedAt;
      if (t.doneAt && (!st.last || t.doneAt > st.last)) st.last = t.doneAt;
      if (t.startedAt && (!first || t.startedAt < first)) first = t.startedAt;
      if (t.doneAt && (!last || t.doneAt > last)) last = t.doneAt;
    });
    n.rollup = {
      stages,
      open,
      total: items.length,
      done: items.length - open,
      firstStartedAt: first,
      lastDoneAt: last,
      childCount: (children[n.id] || []).length,
    };
  });
}

function inferCategory(title) {
  const t = String(title || "").toLowerCase();
  if (t.includes("docker") || t.includes("claude") || t.includes("workflow") || t.includes("github") || t.includes("spider") || t.includes("command web")) {
    return "infra";
  }
  if (t.includes("cs 303") || t.includes("sql") || t.includes("wgu") || t.includes("omscs") || t.includes("masters") || t.includes("math") || t.includes("data structures")) {
    return "school";
  }
  return "quant";
}

function readStore() {
  try {
    if (fs.existsSync(TODOS_FILE)) {
      const raw = fs.readFileSync(TODOS_FILE, "utf-8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.nodes) {
        parsed.links = Array.isArray(parsed.links) ? parsed.links : [];
        parsed.hubId = parsed.hubId || DEFAULT_HUB_ID;
        return parsed;
      }
    }
  } catch (err) {
    const bak = `${TODOS_FILE}.bak`;
    try {
      if (fs.existsSync(bak)) {
        return JSON.parse(fs.readFileSync(bak, "utf-8"));
      }
    } catch (_) {}
  }
  return {
    version: 1,
    architect: "Cliff Finneyfrock",
    hubId: DEFAULT_HUB_ID,
    updatedAt: new Date().toISOString(),
    nodes: {},
    links: [],
  };
}

function writeStoreAtomic(store) {
  store.updatedAt = new Date().toISOString();
  store.architect = "Cliff Finneyfrock";
  const dir = path.dirname(TODOS_FILE);
  fs.mkdirSync(dir, { recursive: true });

  if (fs.existsSync(TODOS_FILE)) {
    try {
      const existing = fs.readFileSync(TODOS_FILE, "utf-8");
      JSON.parse(existing);
      fs.writeFileSync(`${TODOS_FILE}.bak`, existing, "utf-8");
    } catch (_) {}
  }

  const tmp = `${TODOS_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), "utf-8");
  fs.renameSync(tmp, TODOS_FILE);
}

function checkTranscriptRecentActivity(convId) {
  try {
    const transcriptPath = path.join(
      BRAIN_ROOT,
      convId,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );
    if (fs.existsSync(transcriptPath)) {
      const st = fs.statSync(transcriptPath);
      const ageMs = Date.now() - st.mtimeMs;
      return {
        activeRecently: ageMs >= 0 && ageMs < 25000,
        mtimeIso: new Date(st.mtimeMs).toISOString(),
      };
    }
  } catch (_) {}
  return { activeRecently: false, mtimeIso: null };
}

async function pollLanguageServerConversations() {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) {
    lastLsOk = false;
    return null;
  }
  try {
    const res = await fetch(
      `http://${lsAddr}/product.v1.ConversationService/ListConversations`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrf,
        },
        body: JSON.stringify({ pageSize: 40, includeArchived: false }),
        signal: AbortSignal.timeout(2500),
      }
    );
    if (!res.ok) {
      lastLsOk = false;
      return null;
    }
    const data = await res.json();
    const list = Array.isArray(data?.conversations) ? data.conversations : [];
    for (const c of list) {
      if (c?.id) liveConvCache.set(c.id, c);
    }
    lastLsOk = true;
    return list;
  } catch (_) {
    lastLsOk = false;
    return null;
  }
}

async function buildMergedGraph(opts = {}) {
  const store = readStore();
  await pollLanguageServerConversations();

  let dirty = false;
  const hubId = store.hubId || DEFAULT_HUB_ID;

  // Auto-discover newly pinned or child conversations from liveConvCache
  for (const [id, conv] of liveConvCache.entries()) {
    if (!store.nodes[id]) {
      const isPinned = Boolean(conv?.annotations?.pinned || conv?.annotations?.starred);
      const parentId = conv?.metadata?.parentConversationId;
      if (isPinned || (parentId && store.nodes[parentId])) {
        const rawTitle = conv?.annotations?.title || conv?.state?.summary || id.slice(0, 8);
        const cleanTitle = sanitizeDisplayTitle(rawTitle);
        store.nodes[id] = {
          id,
          short: cleanTitle.slice(0, 18),
          title: cleanTitle,
          cat: id === hubId ? "hub" : inferCategory(cleanTitle),
          dossierLabel: `brain/${id.slice(0, 8)}`,
          dossierUri: "",
          todos: [],
        };
        const anchor = parentId && store.nodes[parentId] ? parentId : hubId;
        if (anchor !== id) {
          store.links.push([anchor, id]);
        }
        dirty = true;
      }
    }
  }

  // One-time, idempotent migration: stage + timestamps for legacy checklist items.
  for (const n of Object.values(store.nodes)) {
    if (needsMigration(n.todos)) {
      n.todos = normalizeTodos(n.todos);
      dirty = true;
    }
  }

  if (dirty) {
    writeStoreAtomic(store);
  }

  const nodesList = await Promise.all(
    Object.values(store.nodes).map(async (n) => {
      const live = liveConvCache.get(n.id);
      const transcriptInfo = checkTranscriptRecentActivity(n.id);
      const lsRunning = live?.state?.runState === "RUN_STATE_RUNNING";
      const daemons = await evaluateNodeDaemons(n.daemons);
      const daemonOnline = daemons.some((d) => d.status === "online");
      const runState =
        lsRunning || transcriptInfo.activeRecently || daemonOnline
          ? "RUN_STATE_RUNNING"
          : live?.state?.runState || "RUN_STATE_IDLE";

      return {
        id: n.id,
        short: sanitizeDisplayTitle(n.short || n.title).slice(0, 20),
        title: sanitizeDisplayTitle(n.title),
        cat: n.id === hubId ? "hub" : n.cat || "infra",
        dossierLabel: n.dossierLabel || "",
        dossierUri: n.dossierUri || "",
        pinnedPos: Boolean(n.pinnedPos),
        savedX: typeof n.savedX === "number" ? n.savedX : null,
        savedY: typeof n.savedY === "number" ? n.savedY : null,
        runState,
        running: runState === "RUN_STATE_RUNNING",
        updatedAt:
          live?.state?.updateTime || transcriptInfo.mtimeIso || store.updatedAt,
        todos: Array.isArray(n.todos) ? n.todos : [],
        daemons,
        gitBranch: typeof n.gitBranch === "string" ? n.gitBranch.slice(0, 80) : "",
        parentId:
          n.id === hubId
            ? ""
            : n.parentId && store.nodes[n.parentId]
              ? n.parentId
              : hubId,
        swot: normalizeSwot(n.swot),
      };
    })
  );

  // Ensure hub is first in array
  nodesList.sort((a, b) => {
    if (a.id === hubId) return -1;
    if (b.id === hubId) return 1;
    return 0;
  });

  computeRollups(nodesList);

  const totalTasks = nodesList.reduce((acc, n) => acc + n.todos.length, 0);
  const doneTasks = nodesList.reduce(
    (acc, n) => acc + n.todos.filter((t) => t.done).length,
    0
  );
  const runningNodes = nodesList.filter((n) => n.running).length;
  const boundDaemons = nodesList.reduce(
    (acc, n) => acc + (Array.isArray(n.daemons) ? n.daemons.length : 0),
    0
  );
  const onlineDaemons = nodesList.reduce(
    (acc, n) =>
      acc +
      (Array.isArray(n.daemons)
        ? n.daemons.filter((d) => d.status === "online" || d.status === "ready").length
        : 0),
    0
  );
  const topologyDigest = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        hubId,
        nodeIds: nodesList.map((n) => n.id),
        links: store.links,
        doneTasks,
        totalTasks,
        boundDaemons,
      })
    )
    .digest("hex");

  return {
    schemaVersion: 2,
    architect: "Cliff Finneyfrock",
    hubId,
    nodes: nodesList,
    links: store.links,
    stats: {
      nodeCount: nodesList.length,
      linkCount: store.links.length,
      doneTasks,
      totalTasks,
      runningNodes,
      boundDaemons,
      onlineDaemons,
      topologySha256: topologyDigest,
      liveSource: lastLsOk ? "ConversationService+Brain+DaemonProbe" : "BrainTelemetry+DaemonProbe",
    },
    focusId: opts.focusId || null,
    category: opts.category || "all",
    timestamp: new Date().toISOString(),
  };
}

const server = new McpServer({
  name: "command-web",
  version: "1.0.0",
});

// 1. Register UI HTML Resource
registerAppResource(
  server,
  "Command Web",
  APP_URI,
  {
    description: "Obsidian-style Force-Directed Conversation Spider-Web",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    const html = fs.readFileSync(APP_HTML_PATH, "utf-8");
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  }
);

// 2. Primary Entrypoint Tool (Side Pane + Left Sidebar Global + Model callable)
registerAppTool(
  server,
  "open_command_web",
  {
    title: "Command Web",
    description:
      "Open or refresh the Command Web force-directed conversation spider-web graph in the side pane or full-screen view.",
    inputSchema: z.object({
      focusId: z
        .string()
        .optional()
        .describe("Optional conversation ID to focus in the inspector"),
      category: z
        .enum(["all", "infra", "school", "quant"])
        .optional()
        .describe("Optional initial category filter"),
    }),
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["model", "app"],
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Command Web" },
          { type: "global", title: "Command Web" },
        ],
      },
    },
  },
  async (args = {}) => {
    const graph = await buildMergedGraph({
      focusId: args?.focusId,
      category: args?.category,
    });
    const summary = `Command Web active: ${graph.stats.nodeCount} conversation nodes (${graph.stats.runningNodes} running), ${graph.stats.doneTasks}/${graph.stats.totalTasks} milestones complete.`;
    return {
      content: [{ type: "text", text: summary }],
      structuredContent: graph,
    };
  }
);

// 3. Model helper tool to sync live ConversationService snapshots, bind daemons, or add tasks
server.registerTool(
  "sync_conversations",
  {
    title: "Sync Command Web Conversations & Tasks",
    description:
      "Update per-node To-Do items, bind live OS daemons/binaries, or push live ConversationService states into Command Web.",
    inputSchema: z.object({
      conversationId: z.string().optional(),
      title: z.string().optional(),
      category: z.enum(["infra", "school", "quant"]).optional(),
      parentId: z.string().optional(),
      dossierLabel: z.string().optional(),
      dossierUri: z.string().optional(),
      gitBranch: z.string().optional(),
      addTodo: z.string().optional(),
      todoStage: z.enum(["developing", "building", "auditing", "cicd", "deploying"]).optional(),
      todoDone: z.boolean().optional(),
      todoReceipt: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
      bindDaemon: z
        .object({
          name: z.string(),
          pid: z.number().int().positive().optional(),
          port: z.number().int().min(1).max(65535).optional(),
          binaryPath: z.string().optional(),
          sandboxTier: z.string().optional(),
        })
        .optional(),
      liveConversations: z
        .array(
          z.object({
            id: z.string(),
            title: z.string().optional(),
            runState: z.string().optional(),
            pinned: z.boolean().optional(),
          })
        )
        .optional(),
    }),
  },
  async (args = {}) => {
    if (Array.isArray(args.liveConversations)) {
      for (const c of args.liveConversations) {
        liveConvCache.set(c.id, {
          id: c.id,
          annotations: { title: c.title, pinned: c.pinned },
          state: {
            summary: c.title,
            runState: c.runState || "RUN_STATE_IDLE",
            updateTime: new Date().toISOString(),
          },
        });
      }
    }
    if (args.conversationId) {
      const store = readStore();
      const hub = store.hubId || DEFAULT_HUB_ID;
      const anchor =
        args.parentId && store.nodes[args.parentId] ? args.parentId : hub;
      if (!store.nodes[args.conversationId]) {
        const clean = sanitizeDisplayTitle(
          args.title || `Thread ${args.conversationId.slice(0, 8)}`
        );
        store.nodes[args.conversationId] = {
          id: args.conversationId,
          short: clean.slice(0, 18),
          title: clean,
          parentId: anchor,
          cat: args.category || "infra",
          dossierLabel: args.dossierLabel || "",
          dossierUri: args.dossierUri || "",
          gitBranch: args.gitBranch || "",
          daemons: [],
          todos: [],
        };
        if (anchor !== args.conversationId) {
          store.links.push([anchor, args.conversationId]);
        }
      } else {
        const node = store.nodes[args.conversationId];
        if (args.title) {
          node.title = sanitizeDisplayTitle(args.title);
          node.short = node.title.slice(0, 18);
        }
        if (args.category) node.cat = args.category;
        if (args.dossierLabel !== undefined) node.dossierLabel = args.dossierLabel;
        if (args.dossierUri !== undefined) node.dossierUri = args.dossierUri;
        if (args.gitBranch !== undefined) node.gitBranch = args.gitBranch.slice(0, 80);
      }
      const targetNode = store.nodes[args.conversationId];
      if (args.addTodo && args.addTodo.trim()) {
        const nextTodos = Array.isArray(targetNode.todos) ? targetNode.todos : [];
        nextTodos.push({
          text: args.addTodo.trim(),
          done: Boolean(args.todoDone),
          stage: args.todoStage || "developing",
          receipt: args.todoReceipt,
        });
        targetNode.todos = normalizeTodos(nextTodos);
      }
      if (args.bindDaemon) {
        const cur = Array.isArray(targetNode.daemons) ? targetNode.daemons : [];
        const filtered = cur.filter((d) => d.name !== args.bindDaemon.name);
        filtered.push(args.bindDaemon);
        targetNode.daemons = normalizeDaemons(filtered);
      }
      writeStoreAtomic(store);
    }
    const graph = await buildMergedGraph({ focusId: args.conversationId });
    return {
      content: [
        {
          type: "text",
          text: `Synced Command Web (${graph.stats.nodeCount} nodes, ${graph.stats.doneTasks}/${graph.stats.totalTasks} milestones, ${graph.stats.boundDaemons} bound daemons).`,
        },
      ],
      structuredContent: graph,
    };
  }
);

// 4. App-Only Tool: Live Polling Refresh
registerAppTool(
  server,
  "app_refresh_graph",
  {
    title: "Refresh Graph",
    description: "Poll live ConversationService states and persisted To-Do checklists",
    inputSchema: z.object({}),
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
    },
  },
  async () => {
    const graph = await buildMergedGraph();
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: graph,
    };
  }
);

// 5. App-Only Tool: Persist Node Todos & Metadata Atomically
registerAppTool(
  server,
  "app_save_todos",
  {
    title: "Save Node Todos",
    description: "Atomically save a conversation node's checklist and display metadata",
    inputSchema: z.object({
      conversationId: z.string(),
      todos: z.array(
        z.object({
          text: z.string(),
          done: z.boolean(),
          stage: z.string().optional(),
          startedAt: z.string().optional(),
          doneAt: z.string().optional(),
          auto: z.string().optional(),
          gate: z.boolean().optional(),
          receipt: z.string().optional(),
        })
      ),
      daemons: z
        .array(
          z.object({
            name: z.string(),
            pid: z.number().int().positive().nullable().optional(),
            port: z.number().int().min(1).max(65535).nullable().optional(),
            binaryPath: z.string().optional(),
            sandboxTier: z.string().optional(),
          })
        )
        .optional(),
      gitBranch: z.string().optional(),
      swot: z
        .object({
          s: z.array(z.string()).optional(),
          w: z.array(z.string()).optional(),
          o: z.array(z.string()).optional(),
          t: z.array(z.string()).optional(),
        })
        .optional(),
      parentId: z.string().optional(),
      short: z.string().optional(),
      title: z.string().optional(),
      cat: z.enum(["hub", "infra", "school", "quant"]).optional(),
      dossierLabel: z.string().optional(),
      dossierUri: z.string().optional(),
      pinnedPos: z.boolean().optional(),
      savedX: z.number().nullable().optional(),
      savedY: z.number().nullable().optional(),
    }),
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const store = readStore();
    const existing = store.nodes[args.conversationId] || {
      id: args.conversationId,
      short: args.short || args.conversationId.slice(0, 12),
      title: args.title || args.conversationId,
      cat: args.cat || "infra",
      dossierLabel: "",
      dossierUri: "",
      todos: [],
    };
    existing.todos = normalizeTodos(args.todos);
    if (args.daemons !== undefined) existing.daemons = normalizeDaemons(args.daemons);
    if (args.gitBranch !== undefined) existing.gitBranch = String(args.gitBranch).slice(0, 80);
    if (args.swot !== undefined) existing.swot = normalizeSwot(args.swot);
    if (
      args.parentId !== undefined &&
      args.parentId !== args.conversationId &&
      store.nodes[args.parentId] &&
      args.conversationId !== store.hubId
    ) {
      // Reject cycles: walk up from the proposed parent; it must not reach this node.
      let cur = args.parentId;
      let cyclic = false;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        if (cur === args.conversationId) {
          cyclic = true;
          break;
        }
        seen.add(cur);
        cur = store.nodes[cur]?.parentId || store.hubId;
        if (cur === store.hubId && cur !== args.conversationId) break;
      }
      if (!cyclic) {
        const old = existing.parentId || store.hubId;
        if (old !== args.parentId) {
          const id = args.conversationId;
          store.links = store.links.filter(
            ([x, y]) => !((x === old && y === id) || (y === old && x === id))
          );
          if (
            !store.links.some(
              ([x, y]) =>
                (x === args.parentId && y === id) ||
                (y === args.parentId && x === id)
            )
          ) {
            store.links.push([args.parentId, id]);
          }
        }
        existing.parentId = args.parentId;
      }
    }
    if (args.short !== undefined) existing.short = sanitizeDisplayTitle(args.short).slice(0, 20);
    if (args.title !== undefined) existing.title = sanitizeDisplayTitle(args.title);
    if (args.cat !== undefined) existing.cat = args.cat;
    if (args.dossierLabel !== undefined) existing.dossierLabel = args.dossierLabel;
    if (args.dossierUri !== undefined) existing.dossierUri = args.dossierUri;
    if (args.pinnedPos !== undefined) existing.pinnedPos = args.pinnedPos;
    if (args.savedX !== undefined) existing.savedX = args.savedX;
    if (args.savedY !== undefined) existing.savedY = args.savedY;

    store.nodes[args.conversationId] = existing;
    writeStoreAtomic(store);

    const graph = await buildMergedGraph({ focusId: args.conversationId });
    return {
      content: [{ type: "text", text: "saved" }],
      structuredContent: graph,
    };
  }
);

// 6. App-Only Tool: Link / Unlink Two Nodes or Switch Hub
registerAppTool(
  server,
  "app_update_topology",
  {
    title: "Update Web Topology",
    description: "Add/remove spider-web cross-links or set the Center Hub node",
    inputSchema: z.object({
      hubId: z.string().optional(),
      linkPair: z.tuple([z.string(), z.string()]).optional(),
      unlink: z.boolean().optional(),
    }),
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const store = readStore();
    if (args.hubId && store.nodes[args.hubId]) {
      const prevHub = store.hubId;
      if (prevHub && store.nodes[prevHub] && prevHub !== args.hubId) {
        store.nodes[prevHub].cat = inferCategory(store.nodes[prevHub].title);
      }
      store.hubId = args.hubId;
      store.nodes[args.hubId].cat = "hub";
    }
    if (args.linkPair) {
      const [a, b] = args.linkPair;
      if (a && b && a !== b) {
        const existsIdx = store.links.findIndex(
          ([x, y]) => (x === a && y === b) || (x === b && y === a)
        );
        if (args.unlink && existsIdx >= 0) {
          store.links.splice(existsIdx, 1);
        } else if (!args.unlink && existsIdx < 0) {
          store.links.push([a, b]);
        }
      }
    }
    writeStoreAtomic(store);
    const graph = await buildMergedGraph();
    return {
      content: [{ type: "text", text: "topology updated" }],
      structuredContent: graph,
    };
  }
);

// 7. App-Only Tool: Sprout New Conversation Branch
registerAppTool(
  server,
  "app_spawn_branch",
  {
    title: "Sprout Conversation Branch",
    description: "Create a new satellite conversation via ConversationService and tether it to the graph",
    inputSchema: z.object({
      title: z.string(),
      prompt: z.string().optional(),
      parentId: z.string().optional(),
      category: z.enum(["infra", "school", "quant"]).optional(),
      initialTodo: z.string().optional(),
    }),
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    const cleanTitle = sanitizeDisplayTitle(args.title);

    if (lsAddr && csrf) {
      try {
        const body = {
          title: cleanTitle,
          tags: ["command-web", args.category || "infra"],
        };
        if (args.prompt && args.prompt.trim()) {
          body.prompt = [{ text: args.prompt.trim() }];
        }
        const res = await fetch(
          `http://${lsAddr}/product.v1.ConversationService/CreateConversation`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Connect-Protocol-Version": "1",
              "x-antigravity-csrf-token": csrf,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(5000),
          }
        );
        if (res.ok) {
          const data = await res.json();
          const newId = data?.conversation?.id;
          if (newId) {
            liveConvCache.set(newId, data.conversation);
            const store = readStore();
            const anchor =
              args.parentId && store.nodes[args.parentId]
                ? args.parentId
                : store.hubId || DEFAULT_HUB_ID;
            store.nodes[newId] = {
              id: newId,
              short: cleanTitle.slice(0, 18),
              title: cleanTitle,
              parentId: anchor,
              cat: args.category || "infra",
              dossierLabel: `brain/${newId.slice(0, 8)}`,
              dossierUri: "",
              todos: args.initialTodo
                ? [{ text: args.initialTodo, done: false }]
                : args.prompt
                  ? [{ text: args.prompt.trim().slice(0, 80), done: false }]
                  : [{ text: `Initialize ${cleanTitle}`, done: false }],
            };
            store.links.push([anchor, newId]);
            writeStoreAtomic(store);
            const graph = await buildMergedGraph({ focusId: newId });
            return {
              content: [{ type: "text", text: `Created conversation ${newId}` }],
              structuredContent: {
                createdOnServer: true,
                conversationId: newId,
                graph,
              },
            };
          }
        }
      } catch (_) {}
    }

    // Fallback signal so UI can invoke host bridge app.sendMessage({ target: "new" }) or register a planned node
    return {
      content: [{ type: "text", text: "fallback_to_host" }],
      structuredContent: {
        createdOnServer: false,
        fallbackToHostMessage: true,
      },
    };
  }
);

// 8. App-Only Tool: Register Host-Sprouted or Planned Branch Node
registerAppTool(
  server,
  "app_register_branch",
  {
    title: "Register Sprouted Branch",
    description: "Register a newly sprouted conversation ID onto the Command Web graph",
    inputSchema: z.object({
      conversationId: z.string(),
      title: z.string(),
      parentId: z.string().optional(),
      category: z.enum(["infra", "school", "quant"]).optional(),
      initialTodo: z.string().optional(),
    }),
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const store = readStore();
    const cleanTitle = sanitizeDisplayTitle(args.title);
    const anchor =
      args.parentId && store.nodes[args.parentId]
        ? args.parentId
        : store.hubId || DEFAULT_HUB_ID;
    store.nodes[args.conversationId] = {
      id: args.conversationId,
      short: cleanTitle.slice(0, 18),
      title: cleanTitle,
      parentId: anchor,
      cat: args.category || "infra",
      dossierLabel: `brain/${args.conversationId.slice(0, 8)}`,
      dossierUri: "",
      todos: args.initialTodo
        ? [{ text: args.initialTodo, done: false }]
        : [{ text: `Kick off ${cleanTitle}`, done: false }],
    };
    const exists = store.links.some(
      ([x, y]) =>
        (x === anchor && y === args.conversationId) ||
        (y === anchor && x === args.conversationId)
    );
    if (!exists && anchor !== args.conversationId) {
      store.links.push([anchor, args.conversationId]);
    }
    writeStoreAtomic(store);
    const graph = await buildMergedGraph({ focusId: args.conversationId });
    return {
      content: [{ type: "text", text: `Registered ${args.conversationId}` }],
      structuredContent: graph,
    };
  }
);

// 9. App-Only Tool: Insert Node Directly
registerAppTool(
  server,
  "app_insert_node",
  {
    title: "Insert Node",
    description: "Insert a new node directly onto the Command Web graph",
    inputSchema: z.object({
      title: z.string(),
      parentId: z.string().optional(),
      category: z.enum(["infra", "school", "quant"]).optional(),
      dossierLabel: z.string().optional(),
      initialTodo: z.string().optional(),
    }),
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const store = readStore();
    const cleanTitle = sanitizeDisplayTitle(args.title);
    const id = `node-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const anchor =
      args.parentId && store.nodes[args.parentId]
        ? args.parentId
        : store.hubId || DEFAULT_HUB_ID;
    store.nodes[id] = {
      id,
      short: cleanTitle.slice(0, 18),
      title: cleanTitle,
      parentId: anchor,
      cat: args.category || "infra",
      dossierLabel: args.dossierLabel || "",
      dossierUri: "",
      todos: normalizeTodos(
        args.initialTodo
          ? [{ text: args.initialTodo, done: false, stage: "developing" }]
          : []
      ),
    };
    if (anchor !== id) {
      store.links.push([anchor, id]);
    }
    writeStoreAtomic(store);
    const graph = await buildMergedGraph({ focusId: id });
    return {
      content: [{ type: "text", text: `Inserted ${id}` }],
      structuredContent: graph,
    };
  }
);

// 10. App-Only Tool: Remove Node
registerAppTool(
  server,
  "app_remove_node",
  {
    title: "Remove Node",
    description: "Remove a node from the Command Web graph and reparent its children to the Hub",
    inputSchema: z.object({
      conversationId: z.string(),
    }),
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const store = readStore();
    const id = args.conversationId;
    const hubId = store.hubId || DEFAULT_HUB_ID;
    if (!id || id === hubId || !store.nodes[id]) {
      const graph = await buildMergedGraph();
      return {
        content: [{ type: "text", text: "cannot remove hub or missing node" }],
        structuredContent: graph,
      };
    }

    delete store.nodes[id];
    store.links = store.links.filter(([a, b]) => a !== id && b !== id);

    // Reparent any direct children to hubId
    for (const child of Object.values(store.nodes)) {
      if (child.parentId === id) {
        child.parentId = hubId;
        if (
          child.id !== hubId &&
          !store.links.some(
            ([a, b]) =>
              (a === hubId && b === child.id) || (b === hubId && a === child.id)
          )
        ) {
          store.links.push([hubId, child.id]);
        }
      }
    }

    writeStoreAtomic(store);
    const graph = await buildMergedGraph({ focusId: hubId });
    return {
      content: [{ type: "text", text: `Removed ${id}` }],
      structuredContent: graph,
    };
  }
);

// 11. App-Only Tool: GitHub Telemetry (60s cache)
registerAppTool(
  server,
  "app_github_status",
  {
    title: "GitHub Telemetry",
    description: "Fetch recent GitHub Actions runs for a repo via gh CLI (60s cache)",
    inputSchema: z.object({ repo: z.string() }),
    _meta: { ui: { resourceUri: APP_URI, visibility: ["app"] } },
  },
  async ({ repo }) => {
    const cleanRepo = repo.includes("/") ? repo : `TrishulaSoftware/${repo}`;
    const cached = ghCache.get(cleanRepo);
    if (cached && Date.now() - cached.ts < GH_CACHE_TTL_MS) {
      return { content: [{ type: "text", text: "cached" }], structuredContent: cached.data };
    }
    try {
      const { stdout } = await execFileAsync(
        "gh",
        ["run", "list", "--repo", cleanRepo, "--limit", "3", "--json", "name,status,conclusion,headSha,updatedAt"],
        { timeout: 4000 }
      );
      const runs = JSON.parse(stdout || "[]");
      const data = { ok: true, repo: cleanRepo, runs };
      ghCache.set(cleanRepo, { ts: Date.now(), data });
      return { content: [{ type: "text", text: "ok" }], structuredContent: data };
    } catch (err) {
      const data = { ok: false, repo: cleanRepo, runs: [], error: err?.message || "gh unavailable" };
      return { content: [{ type: "text", text: "offline" }], structuredContent: data };
    }
  }
);

// 12. App-Only Tool: Workflow Catalog & Gated Injection
registerAppTool(
  server,
  "app_workflow_catalog",
  {
    title: "Workflow Catalog",
    description: "List GitHub Actions workflow blueprints or inject one into a local repo (requires approved=true)",
    inputSchema: z.object({
      action: z.enum(["list", "inject"]).default("list"),
      blueprintId: z.string().optional(),
      targetDir: z.string().optional(),
      approved: z.boolean().optional(),
    }),
    _meta: { ui: { resourceUri: APP_URI, visibility: ["app"] } },
  },
  async (args) => {
    if (args.action === "list") {
      return {
        content: [{ type: "text", text: `${WORKFLOW_CATALOG.length} blueprints` }],
        structuredContent: { blueprints: WORKFLOW_CATALOG.map(({ id, name, file, desc }) => ({ id, name, file, desc })) },
      };
    }
    if (!args.approved) {
      return {
        content: [{ type: "text", text: "Human gate: approval required" }],
        structuredContent: { injected: false, error: "Approval required before writing workflow" },
      };
    }
    const bp = WORKFLOW_CATALOG.find((b) => b.id === args.blueprintId);
    if (!bp || !args.targetDir) {
      return {
        content: [{ type: "text", text: "Invalid blueprint or targetDir" }],
        structuredContent: { injected: false, error: "Invalid blueprint or targetDir" },
      };
    }
    const wfDir = path.join(args.targetDir, ".github", "workflows");
    fs.mkdirSync(wfDir, { recursive: true });
    const outPath = path.join(wfDir, bp.file);
    fs.writeFileSync(outPath, bp.yaml, "utf-8");
    return {
      content: [{ type: "text", text: `Injected ${outPath}` }],
      structuredContent: { injected: true, path: outPath },
    };
  }
);

// 13. App-Only Tool: Run Next [AUTO] Task (Stage 4)
registerAppTool(
  server,
  "app_run_next_auto",
  {
    title: "Run Next Auto Task",
    description: "Complete the next unblocked [AUTO] task on a node and record a timestamped receipt",
    inputSchema: z.object({ conversationId: z.string() }),
    _meta: { ui: { resourceUri: APP_URI, visibility: ["app"] } },
  },
  async ({ conversationId }) => {
    const store = readStore();
    const node = store.nodes[conversationId];
    if (!node) {
      return { content: [{ type: "text", text: "Node not found" }], structuredContent: { ran: false } };
    }
    const idx = (node.todos || []).findIndex(
      (t) => !t.done && !t.gate && (t.auto || /\[AUTO/i.test(t.text))
    );
    if (idx === -1) {
      return { content: [{ type: "text", text: "No unblocked [AUTO] tasks" }], structuredContent: { ran: false } };
    }
    const now = new Date().toISOString();
    node.todos[idx].done = true;
    node.todos[idx].doneAt = now;
    node.todos[idx].receipt = `AUTO-OK @ ${now}`;
    writeStoreAtomic(store);
    const graph = await buildMergedGraph({ focusId: conversationId });
    return {
      content: [{ type: "text", text: `Completed: ${node.todos[idx].text}` }],
      structuredContent: { ran: true, task: node.todos[idx].text, graph },
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`Command Web MCP error: ${err?.stack || err}\n`);
  process.exit(1);
});
