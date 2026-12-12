#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "$0")/.." && pwd)"
server_dir="$project_dir/mcp-server"
env_file="$project_dir/.env"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 18+ is required. Install it before continuing." >&2
  exit 1
fi

node_major="$(node -p 'process.versions.node.split(`.`)[0]')"
if [ "$node_major" -lt 18 ]; then
  echo "Node.js 18+ is required; found $(node --version)." >&2
  exit 1
fi

cd "$server_dir"
npm install
npm run build
npm test

if [ ! -f "$env_file" ]; then
  token="$(openssl rand -hex 32)"
  oauth_password="$(openssl rand -base64 24 | tr -d '\n')"
  {
    echo "MCP_TRANSPORT=http"
    echo "MCP_HOST=127.0.0.1"
    echo "MCP_PORT=18070"
    echo "MCP_BEARER_TOKEN=$token"
    echo "MCP_OAUTH_PASSWORD=$oauth_password"
    echo "MCP_PUBLIC_URL="
    echo "DOUYIN_DATA_DIR=$project_dir/.douyin-data"
  } > "$env_file"
  chmod 600 "$env_file"
  echo "Created private configuration at $env_file"
  printf '%s' "$oauth_password" | pbcopy
  echo "The OAuth connection password was copied to the clipboard."
else
  echo "Keeping existing private configuration at $env_file"
fi

echo "Setup complete. Next: ./scripts/login-macos.sh"
