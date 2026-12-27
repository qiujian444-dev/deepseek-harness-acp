---
name: deepseek-harness-acp
description: 通过 ACP 调度本机 DeepSeek Harness（DSH）干活：用 dsh_run 发送任务（可指定 provider / model / reasoningEffort），用 sessionId 续接多轮持久会话；dsh_models 实时查看供应商/模型/倍率与自动免费计划，dsh_settings_get / dsh_settings_save 读取保存设置，dsh_sessions 列出会话，dsh_session_close 关闭会话，dsh_cancel 取消任务。
---

# DeepSeek Harness（ACP）调度

本插件把本机安装的 **DeepSeek Harness** 通过 ACP（Agent Client Protocol，JSON-RPC stdio）接进 ZCode，让主 Agent 可以把整段任务派给它执行。它还带有可视化设置面板（会话侧边栏插件 UI「DeepSeek Harness 设置」），用于选择模型（按供应商分组、支持搜索、显示实时倍率）、配置第三方连接器，以及自动选择免费模型。

## 什么时候用

- 用户要求「交给 DeepSeek Harness / DSH 做」「用 DeepSeek 的模型干活」「让另一个模型来写/改/查」时
- 需要指定供应商（provider）和模型（model）来执行时
- 需要多轮对话：第一轮拿 `sessionId`，后续带 `sessionId` 继续同一会话
- 需要查看有什么模型可用、当前倍率 / 免费模型、查看历史会话、查看或修改插件设置时

## 工具一览（MCP，server 名 `deepseek-harness-acp`）

| 工具 | 用途 |
|---|---|
| `dsh_run` | **主入口**。发送一个任务给 DSH，返回 `{sessionId, stopReason, text, toolCalls, usage, warnings, autoFree}` |
| `dsh_models` | **实时**列出供应商/模型/倍率（`multiplier`、`multiplierText`、`isFree`）、免费模型、`autoFree` 选择计划、已加载连接器和警告 |
| `dsh_sessions` | 列出持久化会话（`session/list`，可带 `cwd` 过滤） |
| `dsh_settings_get` | 读取当前设置、路径检测、已加载第三方连接器、面板打开方式 |
| `dsh_settings_save` | 保存设置（部分更新，写入本地 `~/.deepseek-harness-acp/settings.json`） |
| `dsh_session_close` | 关闭一个会话（仍可 resume） |
| `dsh_cancel` | 取消某会话正在执行的 prompt |
| `dsh_status` | 查看插件配置、连接器、ACP 子进程状态 |

## 调用要点

1. **首次调用**：`dsh_run(task="...")` 会自动新建一个 ACP 会话；响应里的 `sessionId` 请记住。
2. **多轮对话**：再次调用 `dsh_run(task="...", sessionId="<上次的 sessionId>")` 即续接同一会话（会自动 `session/resume`）。
3. **指定供应商和模型**：
   - `dsh_run(task="...", provider="trae", model="deepseek-v4.1-flash")`
   - 不指定时，若未启用自动免费模型，则使用设置里的默认值（`defaultProvider` / `defaultModel` / `defaultReasoningEffort`）
   - **显式指定 `provider`/`model` 的优先级高于「自动选择免费模型」**；若只想让插件自动挑免费模型，请不要传这两个参数
   - 不确定有哪些可选项时先调 `dsh_models`（返回最新模型与倍率）
4. **自动选择免费模型**：设置里开启 `autoSelectFreeModel` 后，`dsh_run(task="...")`（不显式指定模型）会自动选当前倍率为 0 的免费模型，并优先匹配设置中的候选模型（如 `deepseek-v4.1-flash`）。**请把返回的 `warnings` 转告用户**：没有免费模型、优先候选不免费、或发生自动切换时，都会在 `warnings` / `autoFree` 中说明。
5. **推理强度**：`reasoningEffort: "off" | "low" | "high" | "max"`。
6. **工作目录**：`cwd` 传绝对路径；不传默认是「插件启动时的 ZCode 项目目录」。
7. **超时**：`timeoutMs` 控制等待；默认取设置（30 分钟）。超时会向 DSH 发 `session/cancel`。
8. **设置面板**：可视化设置由会话侧边栏面板启动器中的插件 UI「DeepSeek Harness 设置」提供（面板启动器里可点「查看所有插件」找到）；主 Agent 也可通过 `dsh_settings_get` 读取、`dsh_settings_save` 修改（例如用户要求切换默认模型或开启自动免费模型时）。第三方连接器（trae / workbuddy / opencode-go / qwenwork 等）由插件从本机 DSH 桌面端配置自动加载，`dsh_models` 会显示 `connectors` 与 `connectorWarnings`。

## 典型流程

```
① dsh_models                               # 可选：看实时 provider/model、倍率、免费模型
② dsh_run(task="...", provider="trae", model="deepseek-v4.1-flash")
   → { sessionId: "xxx", text: "...", warnings: [...], autoFree: {...} }
③ dsh_run(task="继续第二轮", sessionId="xxx")
   → { text: "..." }
④ dsh_session_close(sessionId="xxx")
```

## 返回结构（dsh_run）

```json
{
  "ok": true,
  "sessionId": "…",
  "created": true,
  "stopReason": "end_turn",
  "text": "<DSH 的最终答复>",
  "messages": 1,
  "toolCalls": [{ "title": "pwsh", "status": "completed" }],
  "usage": { "used": 9038, "size": 1048576 },
  "thoughtChars": 166,
  "warnings": [],
  "autoFree": {
    "enabled": true,
    "active": true,
    "availableFreeCount": 17,
    "preferred": ["deepseek-v4.1-flash"],
    "selected": { "provider": "workbuddy-global", "id": "deepseek-v4.1-flash", "multiplierText": "免费", "isFree": true },
    "switched": [],
    "warnings": []
  }
}
```

`text` 取的是最后一条非空 assistant 消息；`toolCalls` 给出执行过的工具名与状态便于复核；`warnings` 必须展示给用户。

## 注意

- DSH 跑在自己独立的沙箱/权限体系中（`permissionMode` 可配置）；所有权限询问由插件按 `autoApprove` 自动应答。
- 每一条 `dsh_run` 是一个 ACP prompt；推进多轮请在 prompt 中明确你的上下文，或复用同一个 `sessionId`。
- 任一步失败时工具会返回 `isError: true` 与错误文本（自动免费模式下会列出尝试过的模型与失败原因）。
- 模型倍率来源：连接器模型名/描述（如 `· x0.06`）、`dsh-opencode-go` 缓存计算、或模型名 `free` 标记；未提供时显示 `—` 且不视为免费。
