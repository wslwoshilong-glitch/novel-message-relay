# 小说消息中转台（novel-message-relay）

一个本地运行的「AI 写作 ↔ AI 审稿」中转程序：

- **写作端**（如 Antigravity / Gemini）通过 MCP 工具提交整章正文；
- **审稿端**（Codex，经官方 App Server）在固定的专用聊天里审稿并返回结构化结论；
- 程序只做传话、存档与连续性索引，**不自行判断文学质量、不规划剧情**；作者始终拥有最终裁决。

> 本仓库只包含程序框架，不含任何小说正文、设定、连续性档案或审稿记录。

## 功能

| 模块 | 说明 |
| --- | --- |
| MCP 服务（`server.mjs`） | 暴露 `relay_status`、`relay_get_continuity`、`relay_to_editor` 三个工具 |
| 后台服务（`broker.mjs` / `control.mjs`） | 仅监听 `127.0.0.1`，本地访问凭据自动生成 |
| 控制面板（`panel.html`） | 逐条确认 / 自动传话 / 暂停，单次放行、中断、仅补存、仅修复档案 |
| 存稿（`relay.mjs` / `store.mjs`） | 编辑通过稿按 `正文.txt`、`审核回复.txt`、`记录.json` 归档，附 SHA-256；投递去重、断线后待核对，不自动重发 |
| 连续性档案（`continuity.mjs`） | 审稿时同轮返回事实增量（设定、人物状态、知情边界、伏笔、冲突），校验原文引文后入档；写作前可只读检索 |
| 精简模式（`economy.mjs` / `diff-preview.mjs`） | 控制档案预算；小修时可选差异送审 |
| Muse 辅审（`muse-*.mjs` / `sheets-*.mjs`，可选） | 经 Google Sheets 或本地文件夹交接副编辑意见，默认关闭 |

## 运行要求

- Windows（启动脚本与 DPAPI 凭据保护依赖 Windows；核心逻辑为纯 Node）
- Node.js 20+，无第三方依赖
- 本机已登录的 Codex（使用 `codex app-server`）

## 快速开始

1. 复制配置：`copy settings.example.json settings.json`，填写：
   - `threadId`：Codex 中专用审稿聊天 ID（也可用 `node setup-branch.mjs <源聊天ID> <源回合ID> [分支名]` 从现有编辑聊天分叉出一个专用分支）；
   - `archiveRoot`：通过稿保存目录（绝对路径）；
   - `model`、`reasoningEffort`：审稿模型与思考强度。
2. `node install.mjs`：登记 MCP 条目并创建桌面快捷方式（会备份原 MCP 配置）。
3. 刷新写作端的 MCP 列表，先只调用 `relay_status` 检查连接。
4. 双击「打开中转台.cmd」打开控制面板（默认「逐条确认」）。
5. `node check.mjs`：真实 MCP 握手与只读检查，不调用模型。`node launch.mjs --stop`：空闲时停止后台服务。

## 写作端调用约定

- **写作前**：`relay_get_continuity`，传 `chapter` 与 `entities` / `query` / `ids`，获取已入档依据（只读，0 次模型调用）。
- **讨论**：`relay_to_editor`，`kind=message`。
- **交稿**：`relay_to_editor`，`kind=draft`，填写 `chapter`、`revision`；`message` 只放完整正文；`message_id` 对同一次投递保持稳定，正文变化时更换。
- 收到暂停、错误、`control.stopRequested=true` 或 `verdict=needs_author` 时，写作端应停止并等待作者。

## 数据与隐私

以下目录/文件会在本地生成，均已写入 `.gitignore`，**请勿提交**：

- `settings.json`、`branch-setup.json`、`mcp-entry.json`（含聊天 ID 与本机路径）
- `runtime/`（投递记录、完整原文、审核回复、访问令牌、加密的 Google 凭据）
- `continuity/`（连续性档案，含稿件摘录）
- 你的 `archiveRoot` 通过稿目录

## 说明

- 原项目中包含真实稿件样例的测试文件、历史回填脚本和私有交接文档未随本仓库发布。
- 审稿与写作仍按各自平台正常计费/计额度，本程序的等待、轮询与存稿不调用模型。
