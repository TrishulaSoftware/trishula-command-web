import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmdweb-contract-"));
const todosPath = path.join(tmpDir, "todos.json");

try {
  const transport = new StdioClientTransport({
    command: "node",
    args: [path.resolve("dist/server.cjs"), `--todos_file=${todosPath}`],
    env: { ...process.env },
  });
  const client = new Client({ name: "cmdweb-ci", version: "2.0.0" });
  await client.connect(transport);

  // 1. Initialize empty graph & insert hub + child nodes
  const insParent = await client.callTool({
    name: "app_insert_node",
    arguments: { title: "Core Systems Hub", category: "infra", initialTodo: "Boot mission control" },
  });
  const parentId = insParent.structuredContent.focusId;
  assert.ok(parentId, "Parent node inserted");

  // 2. Sync daemon PID binding + 64-hex SHA-256 receipt via sync_conversations
  const sampleReceipt = "a".repeat(64);
  const syncRes = await client.callTool({
    name: "sync_conversations",
    arguments: {
      conversationId: "child-worker-1",
      title: "Sandbox Worker Node",
      parentId,
      category: "infra",
      gitBranch: "main",
      addTodo: "Verify Low-Integrity boundary",
      todoStage: "auditing",
      todoDone: true,
      todoReceipt: sampleReceipt,
      bindDaemon: {
        name: "live-ci-runner",
        pid: process.pid,
        sandboxTier: "Win32-Low-MIC",
      },
    },
  });
  const g = syncRes.structuredContent;
  assert.equal(g.schemaVersion, 2);
  assert.match(g.stats.topologySha256, /^[0-9a-f]{64}$/);

  const worker = g.nodes.find((n) => n.id === "child-worker-1");
  assert.ok(worker);
  assert.equal(worker.running, true, "Live bound PID elevates node to RUNNING");
  assert.equal(worker.daemons[0].status, "online");
  assert.equal(worker.todos[0].receipt, sampleReceipt);

  // 3. Cycle rejection check: parent cannot be reparented under its own child
  const parentNode = g.nodes.find((n) => n.id === parentId);
  const cycRes = await client.callTool({
    name: "app_save_todos",
    arguments: {
      conversationId: parentId,
      todos: parentNode.todos,
      parentId: "child-worker-1",
    },
  });
  const afterParent = cycRes.structuredContent.nodes.find((n) => n.id === parentId);
  assert.notEqual(afterParent.parentId, "child-worker-1", "Cyclic parent assignment rejected");

  // 4. Verify atomic .bak shadow backup creation
  assert.ok(fs.existsSync(todosPath));
  assert.ok(fs.existsSync(`${todosPath}.bak`));

  await client.close();
  console.log("COMMAND_WEB_SCHEMA_V2_CONTRACT_TESTS: PASS");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
