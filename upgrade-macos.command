#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
chmod +x scripts/*.sh *.command
./scripts/upgrade-macos.sh
read -r -p "按回车关闭窗口…"
