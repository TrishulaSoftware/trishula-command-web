---
name: command-web
description: >-
  Open, update, and sync the Command Web Obsidian-style force-directed
  conversation and daemon spider-web graph in MCP Apps-capable hosts.
---

# Command Web (Schema v2)

**Command Web** renders an interactive force-directed topological mission control graph linking live conversations, 5-stage SDLC rollups, SWOT matrices, live OS daemons (`PID` / localhost TCP port probes), and SHA-256 task receipts, backed by atomic `.tmp` + `.bak` shadow persistence.

## Primary Tools

- `open_command_web`: Opens or refreshes the force-directed mission control graph (`aux_pane` and `global` entrypoints).
- `sync_conversations`: Upserts nodes, binds live OS daemons/ports/binaries, and appends stage-gated milestones with optional 64-hex SHA-256 verification receipts.
