import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";
import { z } from "zod";

const app = new App({ name: "Command Web", version: "1.0.0" }, {});

let hubId = "7c4bac63-49a3-45fe-9e93-25df2d51d122";
let nodes = [];
let nodeById = {};
let links = [];
let selectedId = hubId;
let hoveredId = null;
let draggingNode = null;
let dragMoved = false;
let panning = false;
let panStart = { x: 0, y: 0, ox: 0, oy: 0 };
let zoom = 1;
let offsetX = 0;
let offsetY = 0;
let activeFilter = "all";
let searchQuery = "";
let tick = 0;
let connected = false;
let pollInFlight = false;
let hostCaps = {};
const collapsed = new Set();
let inspectorTab = "checklist";

const canvas = document.getElementById("webCanvas");
const ctx = canvas.getContext("2d");

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove("show"), 2200);
}

function getColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (k, fb) => cs.getPropertyValue(k).trim() || fb;
  const isLight = document.documentElement.dataset.theme === "light" || document.documentElement.classList.contains("light");
  return {
    fg: v("--color-text-primary", isLight ? "#0f172a" : "#f1f5f9"),
    muted: v("--color-text-secondary", isLight ? "#475569" : "#94a3b8"),
    card: v("--color-background-secondary", isLight ? "#ffffff" : "#0f172a"),
    border: v("--color-border-primary", isLight ? "rgba(15,23,42,0.18)" : "rgba(148,163,184,0.24)"),
    hub: "#f59e0b",
    infra: "#38bdf8",
    school: "#a78bfa",
    quant: "#34d399",
    running: "#10b981",
  };
}

function catColor(cat, c) {
  if (cat === "hub") return c.hub;
  if (cat === "infra") return c.infra;
  if (cat === "school") return c.school;
  return c.quant;
}

function ingestGraph(graph, preservePositions = true) {
  if (!graph || !Array.isArray(graph.nodes)) return;
  hubId = graph.hubId || hubId;
  links = Array.isArray(graph.links) ? graph.links : [];

  const w = canvas.clientWidth || 520;
  const h = canvas.clientHeight || 380;
  const cx = w / 2;
  const cy = h / 2;
  const total = graph.nodes.length;

  const nextNodes = graph.nodes.map((incoming, idx) => {
    const prev = preservePositions ? nodeById[incoming.id] : null;
    const isHub = incoming.id === hubId || idx === 0;
    const angle = isHub ? 0 : ((idx - 1) / Math.max(total - 1, 1)) * Math.PI * 2;
    const dist = isHub ? 0 : (idx % 2 === 0 ? 128 : 154);

    let x = prev && prev.x !== undefined ? prev.x : cx + Math.cos(angle) * dist;
    let y = prev && prev.y !== undefined ? prev.y : cy + Math.sin(angle) * dist;
    if (!prev && typeof incoming.savedX === "number" && typeof incoming.savedY === "number") {
      x = cx + incoming.savedX;
      y = cy + incoming.savedY;
    }

    return {
      ...incoming,
      x,
      y,
      vx: prev ? prev.vx : 0,
      vy: prev ? prev.vy : 0,
      initAngle: angle,
      initDist: dist,
      pinnedPos: prev ? prev.pinnedPos : Boolean(incoming.pinnedPos),
      r: isHub ? 24 : 15,
    };
  });

  nodes = nextNodes;
  nodeById = Object.fromEntries(nodes.map((n) => [n.id, n]));

  if (graph.focusId && nodeById[graph.focusId]) {
    selectedId = graph.focusId;
  } else if (!nodeById[selectedId] && nodes[0]) {
    selectedId = nodes[0].id;
  }

  if (graph.category && ["all", "infra", "school", "quant"].includes(graph.category) && !preservePositions) {
    setCategoryFilter(graph.category);
  }

  const st = graph.stats || {};
  document.getElementById("telemetrySource").textContent = `Live: ${st.liveSource || "Active"}`;
  document.getElementById("runningSummary").textContent =
    st.runningNodes > 0 ? `${st.runningNodes} RUNNING` : "ALL IDLE";

  updateFilterCounts();
  renderInspector();
}

function updateFilterCounts() {
  document.querySelectorAll(".flt-btn").forEach((btn) => {
    const cat = btn.dataset.cat;
    if (cat === "all") {
      btn.textContent = `All (${nodes.length})`;
    } else {
      const cnt = nodes.filter((n) => n.cat === cat).length;
      const label = cat === "infra" ? "Infra" : cat === "school" ? "Academic" : "Quant";
      btn.textContent = `${label} (${cnt})`;
    }
  });
}

function setCategoryFilter(cat) {
  activeFilter = cat;
  document.querySelectorAll(".flt-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.cat === cat);
  });
}

function hiddenByCollapse(n) {
  const seen = new Set();
  let p = n.parentId;
  while (p && !seen.has(p)) {
    if (collapsed.has(p)) return true;
    seen.add(p);
    p = nodeById[p]?.parentId;
  }
  return false;
}

function isVisible(n) {
  if (n.id === hubId || n.cat === "hub") return true;
  if (hiddenByCollapse(n)) return false;
  if (activeFilter !== "all" && n.cat !== activeFilter) return false;
  if (!searchQuery) return true;
  const hay = `${n.short} ${n.title} ${n.dossierLabel} ${n.todos.map((t) => t.text).join(" ")}`.toLowerCase();
  return hay.includes(searchQuery);
}

function toWorld(mx, my) {
  const w = canvas.clientWidth || 520;
  const h = canvas.clientHeight || 380;
  return {
    x: (mx - w / 2 - offsetX) / zoom + w / 2,
    y: (my - h / 2 - offsetY) / zoom + h / 2,
  };
}

function resetPositions() {
  const w = canvas.clientWidth || 520;
  const h = canvas.clientHeight || 380;
  const cx = w / 2;
  const cy = h / 2;
  zoom = 1;
  offsetX = 0;
  offsetY = 0;
  document.getElementById("zoomLabel").textContent = "100%";
  nodes.forEach((n, i) => {
    n.pinnedPos = false;
    if (n.id === hubId || i === 0) {
      n.x = cx;
      n.y = cy;
    } else {
      n.x = cx + Math.cos(n.initAngle) * n.initDist;
      n.y = cy + Math.sin(n.initAngle) * n.initDist;
    }
    n.vx = 0;
    n.vy = 0;
  });
  renderInspector();
}

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function stepPhysics() {
  const w = canvas.clientWidth || 520;
  const h = canvas.clientHeight || 380;
  const cx = w / 2;
  const cy = h / 2;

  const hub = nodeById[hubId] || nodes[0];
  if (hub && draggingNode !== hub && !hub.pinnedPos) {
    hub.vx += (cx - hub.x) * 0.09;
    hub.vy += (cy - hub.y) * 0.09;
  }

  for (let i = 0; i < nodes.length; i++) {
    if (!isVisible(nodes[i])) continue;
    for (let j = i + 1; j < nodes.length; j++) {
      if (!isVisible(nodes[j])) continue;
      const a = nodes[i];
      const b = nodes[j];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.max(1, Math.hypot(dx, dy));
      const d2 = d * d;
      const force = 2100 / d2;
      const fx = (dx / d) * force;
      const fy = (dy / d) * force;
      if (draggingNode !== a && !a.pinnedPos) {
        a.vx -= fx;
        a.vy -= fy;
      }
      if (draggingNode !== b && !b.pinnedPos) {
        b.vx += fx;
        b.vy += fy;
      }
    }
  }

  // Cluster hulls (Infra, Academic, Quant)
  ["infra", "school", "quant"].forEach((cat) => {
    const pts = nodes.filter((n) => n.cat === cat && isVisible(n));
    if (pts.length < 2) return;
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    const maxR = Math.max(...pts.map((p) => Math.hypot(p.x - cx, p.y - cy))) + 34;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, maxR, 0, Math.PI * 2);
    ctx.fillStyle = catColor(cat, c);
    ctx.globalAlpha = 0.04;
    ctx.fill();
    ctx.globalAlpha = 0.16;
    ctx.strokeStyle = catColor(cat, c);
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.stroke();
    ctx.restore();
  });

  links.forEach(([idA, idB]) => {
    const a = nodeById[idA];
    const b = nodeById[idB];
    if (!a || !b || !isVisible(a) || !isVisible(b)) return;
    const isSpoke = a.id === hubId || b.id === hubId;
    const targetLen = isSpoke ? 132 : 88;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.max(1, Math.hypot(dx, dy));
    const k = isSpoke ? 0.024 : 0.013;
    const f = (d - targetLen) * k;
    const fx = (dx / d) * f;
    const fy = (dy / d) * f;
    if (draggingNode !== a && !a.pinnedPos) {
      a.vx += fx;
      a.vy += fy;
    }
    if (draggingNode !== b && !b.pinnedPos) {
      b.vx -= fx;
      b.vy -= fy;
    }
  });

  nodes.forEach((n) => {
    if (!isVisible(n) || draggingNode === n || n.pinnedPos) return;
    n.vx *= 0.82;
    n.vy *= 0.82;
    n.x += n.vx;
    n.y += n.vy;
  });
}

function draw() {
  tick++;
  const c = getColors();
  const w = canvas.clientWidth || 520;
  const h = canvas.clientHeight || 380;
  ctx.clearRect(0, 0, w, h);
  if (!nodes.length) return;

  ctx.save();
  ctx.translate(w / 2 + offsetX, h / 2 + offsetY);
  ctx.scale(zoom, zoom);
  ctx.translate(-w / 2, -h / 2);

  const hub = nodeById[hubId] || nodes[0];
  if (hub) {
    ctx.save();
    ctx.strokeStyle = c.border;
    ctx.setLineDash([2, 5]);
    ctx.lineWidth = 1;
    [70, 132, 194].forEach((rad) => {
      ctx.beginPath();
      ctx.arc(hub.x, hub.y, rad, 0, Math.PI * 2);
      ctx.stroke();
    });
    ctx.restore();
  }

  // Cluster hulls (Infra, Academic, Quant)
  ["infra", "school", "quant"].forEach((cat) => {
    const pts = nodes.filter((n) => n.cat === cat && isVisible(n));
    if (pts.length < 2) return;
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    const maxR = Math.max(...pts.map((p) => Math.hypot(p.x - cx, p.y - cy))) + 34;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, maxR, 0, Math.PI * 2);
    ctx.fillStyle = catColor(cat, c);
    ctx.globalAlpha = 0.04;
    ctx.fill();
    ctx.globalAlpha = 0.16;
    ctx.strokeStyle = catColor(cat, c);
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.stroke();
    ctx.restore();
  });

  links.forEach(([idA, idB]) => {
    const a = nodeById[idA];
    const b = nodeById[idB];
    if (!a || !b || !isVisible(a) || !isVisible(b)) return;
    const hi =
      selectedId === a.id ||
      selectedId === b.id ||
      hoveredId === a.id ||
      hoveredId === b.id;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    const edgeCat = b.id === hubId ? a.cat : b.cat;
    ctx.strokeStyle = hi ? catColor(edgeCat, c) : c.border;
    ctx.globalAlpha = hi ? 0.88 : 0.42;
    ctx.lineWidth = hi ? 2 : 1.1;
    ctx.stroke();
    ctx.globalAlpha = 1;
  });

  nodes.forEach((n) => {
    if (!isVisible(n)) return;
    const col = catColor(n.cat, c);
    const isSel = n.id === selectedId;
    const isHov = n.id === hoveredId;
    const ru = n.rollup || { done: 0, total: n.todos.length, childCount: 0 };
    const doneCnt = ru.done;
    const pct = ru.total ? ru.done / ru.total : 0;

    // Bottleneck glow when >3 open tasks
    const openCnt = (ru.total || 0) - (ru.done || 0);
    if (openCnt > 3 && n.id !== hubId) {
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r + 4, 0, Math.PI * 2);
      ctx.strokeStyle = openCnt > 6 ? "#ef4444" : "#f59e0b";
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    if (n.running || n.id === hubId) {
      const pulseR = n.r + 5 + Math.sin(tick * 0.09) * 3.5;
      ctx.beginPath();
      ctx.arc(n.x, n.y, pulseR, 0, Math.PI * 2);
      ctx.strokeStyle = n.running ? c.running : col;
      ctx.globalAlpha = n.running ? 0.65 : 0.25;
      ctx.lineWidth = 2.2;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    ctx.beginPath();
    ctx.arc(n.x, n.y, n.r + (isSel ? 2 : 0), 0, Math.PI * 2);
    ctx.fillStyle = c.card;
    ctx.fill();
    ctx.lineWidth = isSel || isHov ? 2.6 : 1.6;
    ctx.strokeStyle = isSel ? c.fg : col;
    ctx.stroke();

    if (ru.total > 0) {
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r - 3.5, -Math.PI / 2, -Math.PI / 2 + pct * Math.PI * 2);
      ctx.strokeStyle = pct === 1 ? c.running : col;
      ctx.lineWidth = 2.6;
      ctx.stroke();
    }

    if (n.pinnedPos) {
      ctx.beginPath();
      ctx.arc(n.x + n.r - 2, n.y - n.r + 2, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = c.hub;
      ctx.fill();
    }

    ctx.fillStyle = c.fg;
    ctx.font = n.id === hubId ? "bold 10px monospace" : "10px monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(`${doneCnt}/${ru.total}`, n.x, n.y);
    if (collapsed.has(n.id) && ru.childCount) {
      ctx.font = "bold 10px sans-serif";
      ctx.fillStyle = c.hub;
      ctx.fillText(`+${ru.childCount}`, n.x + n.r + 8, n.y - n.r + 2);
    }

    ctx.font = isSel ? "bold 11px sans-serif" : "11px sans-serif";
    ctx.fillStyle = isSel ? c.fg : c.muted;
    ctx.fillText(n.short, n.x, n.y + n.r + 12);
  });

  ctx.restore();

  // Corner Minimap
  const mmW = 78, mmH = 54, mmX = w - mmW - 10, mmY = h - mmH - 24;
  ctx.save();
  ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
  ctx.strokeStyle = c.border;
  ctx.lineWidth = 1;
  ctx.fillRect(mmX, mmY, mmW, mmH);
  ctx.strokeRect(mmX, mmY, mmW, mmH);
  const xs = nodes.map((n) => n.x), ys = nodes.map((n) => n.y);
  const minX = Math.min(...xs) - 20, maxX = Math.max(...xs) + 20;
  const minY = Math.min(...ys) - 20, maxY = Math.max(...ys) + 20;
  const spanX = Math.max(maxX - minX, 1), spanY = Math.max(maxY - minY, 1);
  nodes.forEach((n) => {
    if (!isVisible(n)) return;
    const px = mmX + ((n.x - minX) / spanX) * (mmW - 8) + 4;
    const py = mmY + ((n.y - minY) / spanY) * (mmH - 8) + 4;
    ctx.beginPath();
    ctx.arc(px, py, n.id === selectedId ? 3 : 2, 0, Math.PI * 2);
    ctx.fillStyle = n.id === selectedId ? c.fg : catColor(n.cat, c);
    ctx.fill();
  });
  ctx.restore();
}

function loop() {
  stepPhysics();
  draw();
  requestAnimationFrame(loop);
}

async function saveNodeToServer(node) {
  if (!connected || !node) return;
  const w = canvas.clientWidth || 520;
  const h = canvas.clientHeight || 380;
  try {
    const res = await app.callServerTool({
      name: "app_save_todos",
      arguments: {
        conversationId: node.id,
        todos: node.todos,
        daemons: node.daemons,
        gitBranch: node.gitBranch,
        pinnedPos: Boolean(node.pinnedPos),
        swot: node.swot,
        parentId: node.id !== hubId && node.parentId ? node.parentId : undefined,
        savedX: node.pinnedPos ? Math.round(node.x - w / 2) : null,
        savedY: node.pinnedPos ? Math.round(node.y - h / 2) : null,
      },
    });
    if (!res.isError && res.structuredContent) {
      ingestGraph(res.structuredContent, true);
    }
  } catch (_) {}
}

function renderInspector() {
  renderInspectorBase();
  const n = nodeById[selectedId] || nodes[0];
  if (n) renderExtras(n);
}

const STAGE_META = [
  ["developing", "Developing"],
  ["building", "Building"],
  ["auditing", "Auditing"],
  ["cicd", "CI/CD"],
  ["deploying", "Deploying"],
];

function mk(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

function fmtDur(ms) {
  if (!(ms > 0)) return "—";
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function descendantsOf(id) {
  const out = new Set();
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop();
    nodes.forEach((x) => {
      if (x.parentId === cur && x.id !== id && !out.has(x.id)) {
        out.add(x.id);
        stack.push(x.id);
      }
    });
  }
  return out;
}

function renderExtras(n) {
  const show = (id, on) => {
    document.getElementById(id).style.display = on ? "flex" : "none";
  };
  document.querySelectorAll(".tab-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.tab === inspectorTab)
  );
  show("progressWrap", inspectorTab === "checklist");
  show("todoList", inspectorTab === "checklist");
  show("addTodoForm", inspectorTab === "checklist");
  show("stagesPanel", inspectorTab === "stages");
  show("daemonsPanel", inspectorTab === "daemons");
  show("swotPanel", inspectorTab === "swot");
  show("githubPanel", inspectorTab === "github");

  const kids = n.rollup?.childCount || 0;
  const cb = document.getElementById("collapseBtn");
  cb.style.display = kids ? "inline-block" : "none";
  cb.textContent = collapsed.has(n.id) ? `Expand (${kids})` : "Collapse";

  // Reparent selector (rebuilt only when its options change, so an open dropdown survives polling)
  const sel = document.getElementById("parentSel");
  if (n.id === hubId) {
    sel.style.display = "none";
  } else {
    sel.style.display = "inline-block";
    const bad = descendantsOf(n.id);
    const opts = nodes.filter((x) => x.id !== n.id && !bad.has(x.id));
    const sig = `${n.id}|${n.parentId}|${opts.map((o) => o.id + o.short).join(",")}`;
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.replaceChildren();
      opts.forEach((x) => {
        const o = mk("option", "", `under: ${x.short}`);
        o.value = x.id;
        if (x.id === n.parentId) o.selected = true;
        sel.appendChild(o);
      });
    }
  }

  if (inspectorTab === "stages") renderStages(n);
  if (inspectorTab === "daemons") renderDaemons(n);
  if (inspectorTab === "swot") renderSwot(n);
  if (inspectorTab === "github") renderGithub(n);
}

function renderDaemons(n) {
  const panel = document.getElementById("daemonsPanel");
  panel.replaceChildren();
  n.daemons = Array.isArray(n.daemons) ? n.daemons : [];

  panel.appendChild(
    mk(
      "div",
      "sec-title",
      `LIVE PROCESS & BINARY BINDINGS (${n.daemons.length})`
    )
  );

  n.daemons.forEach((d, idx) => {
    const row = mk("div", "todo-item");
    const left = mk("div", "");
    left.style.cssText = "display:flex; flex-direction:column; gap:2px; flex:1;";
    const topLine = mk("div", "row-between");
    const titleSpan = mk("strong", "mono", d.name);
    const statusBadge = mk("span", "tag mono", (d.status || "standby").toUpperCase());
    if (d.status === "online") {
      statusBadge.style.color = "#34d399";
      statusBadge.style.borderColor = "rgba(16,185,129,0.5)";
    } else if (d.status === "ready") {
      statusBadge.style.color = "#38bdf8";
      statusBadge.style.borderColor = "rgba(56,189,248,0.5)";
    }
    topLine.appendChild(titleSpan);
    topLine.appendChild(statusBadge);
    left.appendChild(topLine);

    const metaParts = [];
    if (d.pid) metaParts.push(`PID:${d.pid}`);
    if (d.port) metaParts.push(`:${d.port}`);
    if (d.sandboxTier) metaParts.push(d.sandboxTier);
    if (d.binaryPath) metaParts.push(d.binaryPath);
    if (metaParts.length) {
      const metaEl = mk("span", "mono", metaParts.join(" • "));
      metaEl.style.cssText = "font-size:10px; color:var(--color-text-secondary,#94a3b8); word-break:break-all;";
      left.appendChild(metaEl);
    }

    const del = mk("button", "todo-del", "×");
    del.addEventListener("click", () => {
      n.daemons.splice(idx, 1);
      renderInspector();
      saveNodeToServer(n);
    });
    row.appendChild(left);
    row.appendChild(del);
    panel.appendChild(row);
  });

  const form = mk("form", "add-form");
  form.style.flexDirection = "column";
  const row1 = mk("div", "");
  row1.style.cssText = "display:flex; gap:4px;";
  const nameInp = mk("input", "input");
  nameInp.placeholder = "Daemon / binary name...";
  nameInp.style.flex = "2";
  const portInp = mk("input", "input");
  portInp.type = "number";
  portInp.placeholder = "Port";
  portInp.style.width = "68px";
  const pidInp = mk("input", "input");
  pidInp.type = "number";
  pidInp.placeholder = "PID";
  pidInp.style.width = "68px";
  row1.appendChild(nameInp);
  row1.appendChild(portInp);
  row1.appendChild(pidInp);

  const row2 = mk("div", "");
  row2.style.cssText = "display:flex; gap:4px;";
  const binInp = mk("input", "input");
  binInp.placeholder = "Binary path (optional)...";
  binInp.style.flex = "1";
  const tierInp = mk("input", "input");
  tierInp.placeholder = "Tier (e.g. Win32-Low)";
  tierInp.style.width = "120px";
  const addBtn = mk("button", "btn btn-primary", "Bind");
  addBtn.type = "submit";
  row2.appendChild(binInp);
  row2.appendChild(tierInp);
  row2.appendChild(addBtn);

  form.appendChild(row1);
  form.appendChild(row2);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const nm = nameInp.value.trim();
    if (!nm) return;
    const entry = { name: nm };
    const pVal = parseInt(portInp.value, 10);
    const pidVal = parseInt(pidInp.value, 10);
    if (Number.isInteger(pVal) && pVal > 0 && pVal <= 65535) entry.port = pVal;
    if (Number.isInteger(pidVal) && pidVal > 0) entry.pid = pidVal;
    if (binInp.value.trim()) entry.binaryPath = binInp.value.trim();
    if (tierInp.value.trim()) entry.sandboxTier = tierInp.value.trim();
    n.daemons.push(entry);
    saveNodeToServer(n);
    renderInspector();
    showToast(`Bound daemon: ${nm}`);
  });
  panel.appendChild(form);
}

function renderStages(n) {
  const panel = document.getElementById("stagesPanel");
  const ru = n.rollup;
  panel.replaceChildren();
  if (!ru) return;
  const now = Date.now();
  panel.appendChild(
    mk("div", "sec-title", `PIPELINE ROLLUP (this node + ${descendantsOf(n.id).size} descendant(s))`)
  );
  STAGE_META.forEach(([key, label]) => {
    const s = ru.stages[key];
    const pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
    const complete = s.total > 0 && s.done === s.total;
    let elapsed = 0;
    if (s.first) {
      const end = complete && s.last ? Date.parse(s.last) : now;
      elapsed = end - Date.parse(s.first);
    }
    const row = mk("div", "stage-row");
    row.appendChild(mk("span", "", label));
    const bar = mk("div", "stage-bar");
    const fill = mk("div", `stage-fill${complete ? " full" : ""}`);
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);
    row.appendChild(bar);
    row.appendChild(mk("span", "mono", s.total ? `${s.done}/${s.total}` : "—"));
    row.appendChild(mk("span", "mono", s.total ? fmtDur(elapsed) : "—"));
    panel.appendChild(row);
  });

  let eta = "—";
  if (ru.done >= 2 && ru.firstStartedAt && ru.open > 0) {
    const spent = now - Date.parse(ru.firstStartedAt);
    if (spent > 0) eta = `~${fmtDur((ru.open / ru.done) * spent)}`;
  } else if (ru.total > 0 && ru.open === 0) {
    eta = "complete";
  }
  panel.appendChild(
    mk("div", "sec-title", `REMAINING: ${ru.open} open of ${ru.total}  •  ETA ${eta}`)
  );

  const kidsList = nodes.filter((x) => x.parentId === n.id && x.id !== n.id);
  if (kidsList.length) {
    panel.appendChild(mk("div", "sec-title", "CHILD NODES (bottleneck view)"));
    kidsList
      .slice()
      .sort((a, b) => {
        const pa = a.rollup?.total ? a.rollup.done / a.rollup.total : 1;
        const pb = b.rollup?.total ? b.rollup.done / b.rollup.total : 1;
        return pa - pb;
      })
      .forEach((k) => {
        const kr = k.rollup || { done: 0, total: 0, open: 0 };
        const row = mk("div", "child-row");
        row.appendChild(mk("span", "", k.short));
        row.appendChild(
          mk("span", "mono", kr.total ? `${Math.round((kr.done / kr.total) * 100)}%  ${kr.open} open` : "no tasks")
        );
        row.addEventListener("click", () => {
          selectedId = k.id;
          renderInspector();
        });
        panel.appendChild(row);
      });
  }
}

let swotSig = "";
function renderSwot(n) {
  const panel = document.getElementById("swotPanel");
  const sig = JSON.stringify([n.id, n.swot]);
  if (sig === swotSig && panel.childElementCount) return;
  swotSig = sig;
  panel.replaceChildren();
  n.swot = n.swot || { s: [], w: [], o: [], t: [] };
  [
    ["s", "Strengths"],
    ["w", "Weaknesses"],
    ["o", "Opportunities"],
    ["t", "Threats"],
  ].forEach(([k, title]) => {
    const quad = mk("div", `swot-quad ${k}`);
    quad.appendChild(mk("div", "sec-title", title.toUpperCase()));
    (n.swot[k] || []).forEach((text, idx) => {
      const item = mk("div", "swot-item");
      item.appendChild(mk("span", "", text));
      const actions = mk("span", "");
      if (k === "w" || k === "t") {
        const toTask = mk("button", "btn", "→ Task");
        toTask.style.cssText = "padding:1px 5px; font-size:10px; margin-right:3px;";
        toTask.title = k === "w" ? "Queue as a Developing task" : "Queue as an Auditing task";
        toTask.addEventListener("click", () => {
          n.todos.push({
            text: `[SWOT-${k.toUpperCase()}] ${text}`,
            done: false,
            stage: k === "t" ? "auditing" : "developing",
          });
          n.swot[k].splice(idx, 1);
          swotSig = "";
          renderInspector();
          saveNodeToServer(n);
          showToast(`Queued as ${k === "t" ? "Auditing" : "Developing"} task`);
        });
        actions.appendChild(toTask);
      }
      const del = mk("button", "todo-del", "×");
      del.addEventListener("click", () => {
        n.swot[k].splice(idx, 1);
        swotSig = "";
        renderInspector();
        saveNodeToServer(n);
      });
      actions.appendChild(del);
      item.appendChild(actions);
      quad.appendChild(item);
    });
    const form = mk("form", "add-form");
    form.style.borderTop = "none";
    form.style.paddingTop = "2px";
    const inp = mk("input", "input");
    inp.type = "text";
    inp.placeholder = `Add ${title.toLowerCase().slice(0, -1)}...`;
    const add = mk("button", "btn", "+");
    add.type = "submit";
    form.appendChild(inp);
    form.appendChild(add);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const v = inp.value.trim();
      if (!v) return;
      n.swot[k].push(v);
      swotSig = "";
      renderInspector();
      saveNodeToServer(n);
    });
    quad.appendChild(form);
    panel.appendChild(quad);
  });
}

let ghSig = "";
async function renderGithub(n) {
  const panel = document.getElementById("githubPanel");
  if (ghSig === n.id && panel.childElementCount) return;
  ghSig = n.id;
  panel.replaceChildren();

  const repoGuess = (n.dossierLabel || "").split("/").pop()?.replace(/\.md$/i, "") || n.short;
  panel.appendChild(mk("div", "sec-title", `GITHUB TELEMETRY (${repoGuess})`));
  const statusBox = mk("div", "swot-quad", "Checking gh CLI...");
  panel.appendChild(statusBox);

  if (connected) {
    try {
      const res = await app.callServerTool({
        name: "app_github_status",
        arguments: { repo: repoGuess },
      });
      const sc = res?.structuredContent || {};
      statusBox.replaceChildren();
      if (sc.ok && Array.isArray(sc.runs) && sc.runs.length) {
        sc.runs.forEach((r) => {
          const row = mk("div", "swot-item");
          row.appendChild(mk("span", "", `${r.name} (${(r.headSha || "").slice(0, 7)})`));
          row.appendChild(mk("span", "mono", r.conclusion || r.status || "—"));
          statusBox.appendChild(row);
        });
      } else {
        statusBox.textContent = sc.error ? `Offline / local-only (${sc.repo})` : "No recent Actions runs";
      }
    } catch (_) {
      statusBox.textContent = "gh CLI unavailable";
    }
  }

  panel.appendChild(mk("div", "sec-title", "WORKFLOW CATALOG (GATED INJECTION)"));
  if (connected) {
    try {
      const catRes = await app.callServerTool({
        name: "app_workflow_catalog",
        arguments: { action: "list" },
      });
      const bps = catRes?.structuredContent?.blueprints || [];
      bps.forEach((bp) => {
        const row = mk("div", "child-row");
        const left = mk("div", "");
        left.appendChild(mk("div", "", bp.name));
        left.appendChild(mk("div", "mono", bp.desc));
        left.lastChild.style.fontSize = "10px";
        left.lastChild.style.color = "#94a3b8";
        const btn = mk("button", "btn btn-amber", "Inject");
        btn.addEventListener("click", async () => {
          const targetDir = prompt(`Confirm local repo path to write .github/workflows/${bp.file}:`, `./${repoGuess}`);
          if (!targetDir) return;
          const inj = await app.callServerTool({
            name: "app_workflow_catalog",
            arguments: { action: "inject", blueprintId: bp.id, targetDir, approved: true },
          });
          showToast(inj?.structuredContent?.injected ? `Injected ${bp.file}` : "Injection failed");
        });
        row.appendChild(left);
        row.appendChild(btn);
        panel.appendChild(row);
      });
    } catch (_) {}
  }
}

function renderInspectorBase() {
  const n = nodeById[selectedId] || nodes[0];
  if (!n) return;

  const badgeEl = document.getElementById("nodeBadge");
  const catNames = {
    hub: "CENTER HUB",
    infra: "INFRA & DOCKER",
    school: "ACADEMIC",
    quant: "QUANT & PQC",
  };
  badgeEl.textContent = `${catNames[n.cat] || "THREAD"}${n.running ? " • RUNNING" : ""}`;
  badgeEl.className = `badge mono ${n.running ? "running" : n.cat === "hub" ? "hub" : ""}`;

  document.getElementById("nodeTitle").textContent = n.title;
  document.getElementById("nodeDossier").textContent =
    n.dossierLabel || `conversation://${n.id.slice(0, 8)}`;
  document.getElementById("pinPosBtn").textContent = n.pinnedPos ? "Unpin" : "Pin";
  document.getElementById("setHubBtn").style.display = n.id === hubId ? "none" : "inline-block";
  document.getElementById("removeNodeBtn").style.display = n.id === hubId ? "none" : "inline-block";

  const openBtn = document.getElementById("openDossierBtn");
  openBtn.style.display = n.dossierUri ? "inline-block" : "none";

  const attachBtn = document.getElementById("attachCtxBtn");
  attachBtn.style.display = hostCaps?.updateModelContext ? "inline-block" : "none";

  const done = n.todos.filter((t) => t.done).length;
  const tot = n.todos.length;
  document.getElementById("nodeRatio").textContent = `${done}/${tot} done`;
  document.getElementById("nodeBar").style.width = `${tot ? Math.round((done / tot) * 100) : 0}%`;

  const allDone = nodes.reduce((s, x) => s + x.todos.filter((t) => t.done).length, 0);
  const allTot = nodes.reduce((s, x) => s + x.todos.length, 0);
  document.getElementById("globalStats").textContent = `${allDone}/${allTot} tasks`;

  const listEl = document.getElementById("todoList");
  listEl.replaceChildren();
  n.todos.forEach((item, idx) => {
    const row = document.createElement("div");
    row.className = "todo-item";

    const lbl = document.createElement("label");
    lbl.className = "todo-label";

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = Boolean(item.done);
    cb.addEventListener("change", () => {
      n.todos[idx].done = cb.checked;
      renderInspector();
      saveNodeToServer(n);
    });

    const sp = document.createElement("span");
    sp.textContent = item.text;
    if (item.done) sp.className = "todo-done";

    lbl.appendChild(cb);
    if (item.stage) lbl.appendChild(mk("span", "tag mono", item.stage));
    if (item.receipt) {
      const rTag = mk("span", "tag mono", `SHA:${String(item.receipt).slice(0, 8)}`);
      rTag.title = `Receipt: ${item.receipt}`;
      rTag.style.color = "#34d399";
      lbl.appendChild(rTag);
    }
    lbl.appendChild(sp);

    const del = document.createElement("button");
    del.className = "todo-del";
    del.textContent = "×";
    del.title = "Delete milestone";
    del.addEventListener("click", () => {
      n.todos.splice(idx, 1);
      renderInspector();
      saveNodeToServer(n);
    });

    row.appendChild(lbl);
    row.appendChild(del);
    listEl.appendChild(row);
  });
}

function hitNode(wx, wy) {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    if (!isVisible(n)) continue;
    const dx = wx - n.x;
    const dy = wy - n.y;
    if (dx * dx + dy * dy <= (n.r + 6) * (n.r + 6)) return n;
  }
  return null;
}

canvas.addEventListener("pointerdown", (e) => {
  const r = canvas.getBoundingClientRect();
  const pt = toWorld(e.clientX - r.left, e.clientY - r.top);
  const hit = hitNode(pt.x, pt.y);
  dragMoved = false;
  if (hit) {
    selectedId = hit.id;
    draggingNode = hit;
    canvas.setPointerCapture(e.pointerId);
    renderInspector();
  } else {
    panning = true;
    panStart = { x: e.clientX, y: e.clientY, ox: offsetX, oy: offsetY };
    canvas.setPointerCapture(e.pointerId);
  }
});

canvas.addEventListener("pointermove", (e) => {
  const r = canvas.getBoundingClientRect();
  const pt = toWorld(e.clientX - r.left, e.clientY - r.top);
  if (draggingNode) {
    dragMoved = true;
    draggingNode.x = pt.x;
    draggingNode.y = pt.y;
    draggingNode.vx = 0;
    draggingNode.vy = 0;
  } else if (panning) {
    offsetX = panStart.ox + (e.clientX - panStart.x);
    offsetY = panStart.oy + (e.clientY - panStart.y);
  } else {
    const hit = hitNode(pt.x, pt.y);
    hoveredId = hit ? hit.id : null;
    canvas.style.cursor = hit ? "pointer" : "grab";
  }
});

canvas.addEventListener("pointerup", () => {
  if (draggingNode && dragMoved && draggingNode.pinnedPos) {
    saveNodeToServer(draggingNode);
  }
  draggingNode = null;
  panning = false;
});
canvas.addEventListener("pointercancel", () => {
  draggingNode = null;
  panning = false;
});

canvas.addEventListener("dblclick", (e) => {
  const r = canvas.getBoundingClientRect();
  const pt = toWorld(e.clientX - r.left, e.clientY - r.top);
  const hit = hitNode(pt.x, pt.y);
  if (hit) {
    hit.pinnedPos = !hit.pinnedPos;
    renderInspector();
    saveNodeToServer(hit);
  }
});

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.1 : 0.91;
    zoom = Math.max(0.5, Math.min(2.4, zoom * factor));
    document.getElementById("zoomLabel").textContent = `${Math.round(zoom * 100)}%`;
  },
  { passive: false }
);

document.getElementById("addTodoForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const inp = document.getElementById("newTodoInput");
  const txt = inp.value.trim();
  if (!txt) return;
  const n = nodeById[selectedId];
  if (n) {
    n.todos.push({
      text: txt,
      done: false,
      stage: document.getElementById("newTodoStage").value,
    });
    inp.value = "";
    renderInspector();
    saveNodeToServer(n);
  }
});

document.getElementById("pinPosBtn").addEventListener("click", () => {
  const n = nodeById[selectedId];
  if (n) {
    n.pinnedPos = !n.pinnedPos;
    renderInspector();
    saveNodeToServer(n);
  }
});

document.getElementById("setHubBtn").addEventListener("click", async () => {
  const n = nodeById[selectedId];
  if (!n || !connected) return;
  const res = await app.callServerTool({
    name: "app_update_topology",
    arguments: { hubId: n.id },
  });
  if (!res.isError && res.structuredContent) {
    ingestGraph(res.structuredContent, false);
    resetPositions();
    showToast(`Anchored ${n.short} as Center Hub`);
  }
});

document.getElementById("copyUriBtn").addEventListener("click", () => {
  navigator.clipboard?.writeText(`conversation://${selectedId}`);
  showToast(`Copied conversation://${selectedId.slice(0, 8)}...`);
});

document.getElementById("openDossierBtn").addEventListener("click", async () => {
  const n = nodeById[selectedId];
  if (!n || !n.dossierUri || !connected) return;
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri: n.dossierUri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
    if (res?.isError) {
      navigator.clipboard?.writeText(n.dossierUri);
      showToast("Global surface: copied dossier URI to clipboard");
    } else {
      showToast("Opened dossier in side pane");
    }
  } catch (_) {
    navigator.clipboard?.writeText(n.dossierUri);
    showToast("Copied dossier URI to clipboard");
  }
});

document.getElementById("attachCtxBtn").addEventListener("click", async () => {
  const n = nodeById[selectedId];
  if (!n || !connected || !hostCaps?.updateModelContext) return;
  const openItems = n.todos.filter((t) => !t.done).map((t) => `- [ ] ${t.text}`).join("\n");
  const text = `Command Web Node: ${n.title} (conversation://${n.id})\nDossier: ${n.dossierLabel}\nOpen Milestones:\n${openItems || "- None"}`;
  try {
    await app.updateModelContext({
      content: [{ type: "text", text }],
    });
    showToast("Attached node checklist to your next message");
  } catch (_) {
    showToast("Context attach unavailable on this surface");
  }
});

// Sprout Branch Flow
const sproutDrawer = document.getElementById("sproutDrawer");
document.getElementById("sproutToggleBtn").addEventListener("click", () => {
  sproutDrawer.classList.toggle("open");
  if (sproutDrawer.classList.contains("open")) {
    document.getElementById("sproutTitle").focus();
  }
});
document.getElementById("sproutCancelBtn").addEventListener("click", () => {
  sproutDrawer.classList.remove("open");
});

sproutDrawer.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!connected) return;
  const titleEl = document.getElementById("sproutTitle");
  const promptEl = document.getElementById("sproutPrompt");
  const catEl = document.getElementById("sproutCat");
  const submitBtn = document.getElementById("sproutSubmitBtn");

  const title = titleEl.value.trim();
  const prompt = promptEl.value.trim();
  const category = catEl.value;
  if (!title) return;

  submitBtn.disabled = true;
  submitBtn.textContent = "Sprouting...";

  try {
    const res = await app.callServerTool({
      name: "app_spawn_branch",
      arguments: {
        title,
        prompt: prompt || undefined,
        parentId: selectedId,
        category,
        initialTodo: prompt || `Initialize ${title}`,
      },
    });

    const sc = res?.structuredContent || {};
    if (sc.createdOnServer && sc.graph) {
      ingestGraph(sc.graph, true);
      showToast(`Sprouted live thread: ${title}`);
    } else if (hostCaps?.message) {
      // Official MCP App Antigravity extension: spawn new background conversation via host bridge
      const msgText = prompt
        ? `# ${title}\n\n${prompt}`
        : `# ${title}\n\nInitialize workspace dossier and checklist for ${title}.`;
      const msgRes = await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: msgText }],
        _meta: {
          "com.google.antigravity/message": { target: "new" },
        },
      });
      const newConvId =
        msgRes?._meta?.["com.google.antigravity/message"]?.conversationId ||
        `branch-${Date.now().toString(36)}`;
      const reg = await app.callServerTool({
        name: "app_register_branch",
        arguments: {
          conversationId: newConvId,
          title,
          parentId: selectedId,
          category,
          initialTodo: prompt || `Initialize ${title}`,
        },
      });
      if (reg?.structuredContent) {
        ingestGraph(reg.structuredContent, true);
      }
      showToast(`Sprouted background thread: ${title}`);
    } else {
      // Global sidebar fallback: register planned branch node immediately on the spider-web
      const plannedId = `planned-${Date.now().toString(36)}`;
      const reg = await app.callServerTool({
        name: "app_register_branch",
        arguments: {
          conversationId: plannedId,
          title,
          parentId: selectedId,
          category,
          initialTodo: prompt || `Kick off ${title}`,
        },
      });
      if (reg?.structuredContent) {
        ingestGraph(reg.structuredContent, true);
      }
      showToast(`Added branch node: ${title}`);
    }

    titleEl.value = "";
    promptEl.value = "";
    sproutDrawer.classList.remove("open");
  } catch (err) {
    showToast(`Sprout error: ${err?.message || err}`);
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Launch Thread";
  }
});

async function pollRefresh(manual = false) {
  if (!connected || pollInFlight) return;
  pollInFlight = true;
  try {
    const res = await app.callServerTool({
      name: "app_refresh_graph",
      arguments: {},
    });
    if (!res.isError && res.structuredContent) {
      ingestGraph(res.structuredContent, true);
      if (manual) showToast("Synced live telemetry");
    }
  } catch (_) {
  } finally {
    pollInFlight = false;
  }
}

document.querySelectorAll(".tab-btn").forEach((b) =>
  b.addEventListener("click", () => {
    inspectorTab = b.dataset.tab;
    renderInspector();
  })
);
document.getElementById("collapseBtn").addEventListener("click", () => {
  const n = nodeById[selectedId];
  if (!n) return;
  if (collapsed.has(n.id)) collapsed.delete(n.id);
  else collapsed.add(n.id);
  renderInspector();
});
document.getElementById("parentSel").addEventListener("change", async (e) => {
  const n = nodeById[selectedId];
  if (!n || !e.target.value) return;
  n.parentId = e.target.value;
  await saveNodeToServer(n);
  showToast(`Moved ${n.short} under ${nodeById[n.parentId]?.short || "parent"}`);
});

document.getElementById("syncBtn").addEventListener("click", () => pollRefresh(true));

// Insert Node Flow
const insertDrawer = document.getElementById("insertDrawer");
document.getElementById("insertNodeBtn").addEventListener("click", () => {
  insertDrawer.classList.toggle("open");
  if (insertDrawer.classList.contains("open")) {
    document.getElementById("insertTitle").focus();
  }
});
document.getElementById("insertCancelBtn").addEventListener("click", () => {
  insertDrawer.classList.remove("open");
});
insertDrawer.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!connected) return;
  const titleEl = document.getElementById("insertTitle");
  const catEl = document.getElementById("insertCat");
  const todoEl = document.getElementById("insertTodo");
  const title = titleEl.value.trim();
  if (!title) return;
  const res = await app.callServerTool({
    name: "app_insert_node",
    arguments: {
      title,
      parentId: selectedId,
      category: catEl.value,
      initialTodo: todoEl.value.trim() || undefined,
    },
  });
  if (!res.isError && res.structuredContent) {
    ingestGraph(res.structuredContent, true);
    showToast(`Inserted node: ${title}`);
  }
  titleEl.value = "";
  todoEl.value = "";
  insertDrawer.classList.remove("open");
});

// Remove Node Flow
document.getElementById("removeNodeBtn").addEventListener("click", async () => {
  const n = nodeById[selectedId];
  if (!n || n.id === hubId || !connected) return;
  const removedName = n.short;
  const res = await app.callServerTool({
    name: "app_remove_node",
    arguments: { conversationId: n.id },
  });
  if (!res.isError && res.structuredContent) {
    ingestGraph(res.structuredContent, true);
    showToast(`Removed node: ${removedName}`);
  }
});

// Export Markdown Snapshot
document.getElementById("exportMdBtn").addEventListener("click", () => {
  const lines = ["# Command Web Status Brief", ""];
  nodes.forEach((n) => {
    const d = n.todos.filter((t) => t.done).length;
    lines.push(`## ${n.title} (${d}/${n.todos.length})`);
    n.todos.forEach((t) => lines.push(`- [${t.done ? "x" : " "}] (${t.stage || "dev"}) ${t.text}`));
    lines.push("");
  });
  navigator.clipboard?.writeText(lines.join("\n"));
  showToast("Copied Markdown status brief to clipboard");
});

// Ctrl+K Quick-Jump Palette
const qj = document.getElementById("quickJump");
const qjInp = document.getElementById("quickJumpInput");
const qjList = document.getElementById("quickJumpList");
function renderQuickJump(q = "") {
  qjList.replaceChildren();
  nodes
    .filter((n) => `${n.short} ${n.title}`.toLowerCase().includes(q.toLowerCase()))
    .slice(0, 10)
    .forEach((n) => {
      const row = mk("div", "child-row");
      row.appendChild(mk("span", "", n.title));
      row.appendChild(mk("span", "mono", `${n.todos.filter((t) => t.done).length}/${n.todos.length}`));
      row.addEventListener("click", () => {
        selectedId = n.id;
        qj.style.display = "none";
        renderInspector();
      });
      qjList.appendChild(row);
    });
}
window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    qj.style.display = qj.style.display === "flex" ? "none" : "flex";
    if (qj.style.display === "flex") {
      qjInp.value = "";
      renderQuickJump("");
      qjInp.focus();
    }
  } else if (e.key === "Escape" && qj.style.display === "flex") {
    qj.style.display = "none";
  }
});
qjInp.addEventListener("input", () => renderQuickJump(qjInp.value));
qj.addEventListener("click", (e) => {
  if (e.target === qj) qj.style.display = "none";
});
document.getElementById("resetBtn").addEventListener("click", resetPositions);
document.getElementById("searchInput").addEventListener("input", (e) => {
  searchQuery = e.target.value.trim().toLowerCase();
});

document.querySelectorAll(".flt-btn").forEach((btn) => {
  btn.addEventListener("click", () => setCategoryFilter(btn.dataset.cat));
});

window.addEventListener("resize", resizeCanvas);

// Register MCP Apps SDK handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  if (args?.category) setCategoryFilter(args.category);
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    resizeCanvas();
    ingestGraph(result.structuredContent, false);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  resizeCanvas();
  loop();
  try {
    await app.connect();
    connected = true;
    hostCaps = app.getHostCapabilities() || {};
    const hostCtx = app.getHostContext();
    if (hostCtx?.theme) applyDocumentTheme(hostCtx.theme);
    if (hostCtx?.styles?.variables) applyHostStyleVariables(hostCtx.styles.variables);
    renderInspector();

    // If opened without initial structuredContent, fetch immediately
    if (nodes.length === 0) {
      await pollRefresh(false);
    }

    // Live 4-second telemetry polling
    setInterval(() => pollRefresh(false), 4000);
  } catch (err) {
    document.getElementById("telemetrySource").textContent = "Standalone Preview";
  }
}

boot();
