#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "$0")/.." && pwd)"
if [ ! -f "$project_dir/.env" ]; then
  echo "Run ./scripts/setup-macos.sh first." >&2
  exit 1
fi

set -a
source "$project_dir/.env"
set +a

cd "$project_dir/mcp-server"
exec npm run start:http
