#!/usr/bin/env bash
# Entry point for MCP client registration (see README: "Registering with an MCP client").
# Sources .env.local itself so no MRD_* value ever appears in argv, shell history, or a
# `claude mcp add` confirmation line.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a
source .env.local
set +a
exec node dist/server.js
