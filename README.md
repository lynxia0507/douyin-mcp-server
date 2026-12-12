# Page Note Douyin MCP

> [!IMPORTANT]
> ## 二次开发与开源声明
>
> 本项目基于 [lancelin111/douyin-mcp-server](https://github.com/lancelin111/douyin-mcp-server) 进行二次开发，原项目采用 MIT License。
>
> 原项目提供抖音登录、Cookie 管理及视频上传等基础能力；本项目在此基础上新增推荐流浏览、搜索、主页与作品读取、评论读取与发布、私信、视频与评论分享、语音转文字等功能。
>
> 本项目保留原项目版权声明与 MIT License。交互流程曾参考 [Lazily01/douyin-cli](https://github.com/Lazily01/douyin-cli) 的公开行为设计，未复制其源码；详情见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
>
> 本项目为非官方工具，与抖音及其关联公司无隶属或授权关系。请遵守平台规则，仅操作你本人有权使用的账号和内容。

> [!CAUTION]
> **不要上传 `.env`、`.douyin-data/`、Cookie、浏览器配置、Bearer Token、OAuth 密码或真实隧道域名。** 这些内容可能直接暴露账号或服务权限。

一个本地优先、基于浏览器自动化的抖音 MCP Server，支持 stdio 与 Streamable HTTP，可连接 ChatGPT 等 MCP 客户端。

## 主要功能

- 登录检查、Cookie 元数据与本地登录态管理
- 上传视频（默认保存草稿）
- 搜索作品、读取主页与第 N 条作品
- 浏览推荐流，可选返回关键帧
- 读取、发布、回复评论
- 点赞、收藏、关注的目标状态控制
- 读取私信会话、发送消息
- 读取私信中的语音转文字、视频分享、评论分享
- 向指定会话分享作品、推荐流作品或评论，可附言
- HTTP Bearer Token 与 OAuth 2.0 Authorization Code + PKCE

完整工具说明见 [功能清单](docs/功能清单.md)。

## macOS 快速安装

要求：macOS、Node.js 18+、npm。

1. 下载并解压 Release 安装包。
2. 双击 `install-macos.command`，或在终端运行：

   ```bash
   chmod +x *.command scripts/*.sh
   ./scripts/setup-macos.sh
   ```

3. 登录：

   ```bash
   ./scripts/login-macos.sh
   ```

4. 在 `.env` 中填写公网 HTTPS 根地址（不要带 `/mcp`）：

   ```dotenv
   MCP_PUBLIC_URL=https://your-domain.example
   ```

5. 启动或重启：

   ```bash
   ./scripts/start-http-macos.sh
   ```

本地地址：

- 健康检查：`http://127.0.0.1:18070/health`
- MCP：`http://127.0.0.1:18070/mcp`

安装时会自动生成 Bearer Token 与 OAuth 连接密码；连接密码会复制到 macOS 剪贴板，不会打印到终端。

## 更新与重启

覆盖新版文件后运行：

```bash
chmod +x scripts/upgrade-macos.sh scripts/start-http-macos.sh
./scripts/upgrade-macos.sh
./scripts/start-http-macos.sh
```

旧版缺少 OAuth 配置时，升级脚本会自动补齐并把连接密码复制到剪贴板，不会清除 `.env` 或 `.douyin-data/`。

## 连接 MCP 客户端

- MCP URL：`https://your-domain.example/mcp`
- 授权时输入安装脚本生成的 OAuth 连接密码
- 公网暴露时只转发端口 `18070`，保留 Bearer/OAuth 验证
- 服务默认只监听 `127.0.0.1`

详细步骤见 [安装与接入教程](docs/安装与接入教程.md)。

## 开发与验证

```bash
cd mcp-server
npm install
npm run build
npm test
```

抖音网页结构变化可能导致选择器失效。主要浏览器交互集中在 `mcp-server/douyin-interactions.ts`，修改后请先在测试账号验证。

## 开源发布建议

最清楚的方式是先 Fork 上游仓库，再把本项目文件提交到你的 Fork；GitHub 会自动保留来源关系。发布给普通用户的压缩包可放在 GitHub Releases，源码仍保留在仓库中。

发布前务必再次执行：

```bash
git status --ignored
git grep -nE 'MCP_BEARER_TOKEN=.+|MCP_OAUTH_PASSWORD=.+|sessionid|ttwid|passport_csrf_token'
```

若第二条命令命中真实值，不要推送。

## 许可与来源

本项目沿用上游 MIT License，详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。原始上游说明保存在 [README-UPSTREAM.md](README-UPSTREAM.md)。
