# Trishula Command Web (Schema v2)

**Force-directed topological mission control MCP App (`@modelcontextprotocol/ext-apps`) binding live AI agent conversations, OS daemon PIDs/ports, 5-stage SDLC rollups, SWOT matrices, and SHA-256 verification receipts onto a single interactive canvas.**

[![CI Verify](https://github.com/TrishulaSoftware/trishula-command-web/actions/workflows/ci-verify.yml/badge.svg)](https://github.com/TrishulaSoftware/trishula-command-web/actions/workflows/ci-verify.yml)
[![Cross-OS Matrix](https://github.com/TrishulaSoftware/trishula-command-web/actions/workflows/cross-os-matrix.yml/badge.svg)](https://github.com/TrishulaSoftware/trishula-command-web/actions/workflows/cross-os-matrix.yml)
[![CodeQL](https://github.com/TrishulaSoftware/trishula-command-web/actions/workflows/codeql.yml/badge.svg)](https://github.com/TrishulaSoftware/trishula-command-web/actions/workflows/codeql.yml)
[![Bandit SAST](https://github.com/TrishulaSoftware/trishula-command-web/actions/workflows/bandit-sast.yml/badge.svg)](https://github.com/TrishulaSoftware/trishula-command-web/actions/workflows/bandit-sast.yml)
[![Docker GHCR](https://github.com/TrishulaSoftware/trishula-command-web/actions/workflows/docker-ghcr.yml/badge.svg)](https://github.com/TrishulaSoftware/trishula-command-web/actions/workflows/docker-ghcr.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)


---

## Core Architecture

Flat Kanban boards fail to capture hierarchical multi-agent systems. **Command Web** provides a local-first force-directed graph over stdio MCP:

- **Fractal WBS & Cycle-Safe Topology**: Reparent branches dynamically with automatic cycle rejection, subtree collapse/expand (`+N` badges), and `Ctrl+K` quick-jump navigation.
- **5-Stage SDLC Rollups (`Developing`, `Building`, `Auditing`, `CI/CD`, `Deploying`)**: Computes descendant stage completion percentages, elapsed wall-clock durations, and child bottleneck rankings.
- **Schema v2 Live OS Daemon & Port Bindings**: Attach native binaries, process `PID`s, or localhost TCP ports directly to graph nodes; real-time probes elevate active nodes to `RUN_STATE_RUNNING`.
- **Cryptographic Task Receipts & Atomic Persistence**: Validates 64-hex `SHA-256` execution receipts per milestone and persists state atomically via `.tmp.<pid>` rename + `.bak` shadow backup.
- **XSS-Free Canvas & DOM Hygiene**: Built with `replaceChildren()` + `textContent` (zero `innerHTML` interpolation) and NaN-proof spring-physics guards (`Math.max(1, Math.hypot(dx, dy))`).

---

## Quick Start

```bash
npm ci
npm run build
npm test
```

### MCP Configuration (`mcp_config.json`)

```json
{
  "mcpServers": {
    "command-web": {
      "command": "node",
      "type": "stdio",
      "args": [
        "/path/to/dist/server.cjs",
        "--todos_file=/path/to/command_web_todos.json"
      ]
    }
  }
}
```

---

## Architect

**Cliff Finneyfrock** — MIT License
