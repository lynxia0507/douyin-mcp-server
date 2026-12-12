#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
chmod +x scripts/*.sh *.command
./scripts/setup-macos.sh
echo
echo "安装完成。下一步双击 login-macos.command 登录抖音。"
read -r -p "按回车关闭窗口…"
