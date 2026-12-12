#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "$0")/.." && pwd)"
env_file="$project_dir/.env"

cd "$project_dir/mcp-server"
npm install
npm run build
npm test

if [ ! -f "$env_file" ]; then
  "$project_dir/scripts/setup-macos.sh"
  exit 0
fi

if ! grep -q '^MCP_OAUTH_PASSWORD=' "$env_file"; then
  oauth_password="$(openssl rand -base64 24 | tr -d '\n')"
  printf '\nMCP_OAUTH_PASSWORD=%s\n' "$oauth_password" >> "$env_file"
else
  oauth_password="$(sed -n 's/^MCP_OAUTH_PASSWORD=//p' "$env_file" | tail -n 1)"
fi

if ! grep -q '^MCP_PUBLIC_URL=' "$env_file"; then
  printf 'MCP_PUBLIC_URL=\n' >> "$env_file"
fi

chmod 600 "$env_file"
printf '%s' "$oauth_password" | pbcopy
echo "Upgrade complete. OAuth password copied to the clipboard."
echo "Restart with: ./scripts/start-http-macos.sh"
