# deepseek-harness-acp

ZCode 插件：把本机安装的 **DeepSeek Harness（DSH）** 通过 **ACP（Agent Client Protocol）** 接进 ZCode，让主 Agent 调度 DSH 中已配置的供应商和模型干活；并提供一个可视化设置面板，实时拉取 DSH 的模型列表与倍率、接入第三方连接器，以及自动选择免费模型。

- **MCP 工具**：`dsh_run`、`dsh_models`、`dsh_sessions`、`dsh_settings_get`、`dsh_settings_save`、`dsh_session_close`、`dsh_cancel`、`dsh_status`
- **可视化设置面板（MCP Apps UI Surface）**：`ui://deepseek-harness-acp/settings`
- **连接方式**：MCP stdio；内部以 `ELECTRON_RUN_AS_NODE=1` 启动 `DeepSeek Harness.exe`，运行 asar 内的 `dsh --profile acp`（JSON-RPC over stdio）

## 功能特性

| 能力 | 说明 |
|---|---|
| 持久会话 | 用 `sessionId` 续接多轮；关闭后仍可 `session/resume` |
| 选择供应商与模型 | 通过 ACP `session/set_config_option` 切换 `model`（值为 JSON 字符串 `["provider","model"]`）和 `reasoning_effort` |
| 实时模型目录 | 每次刷新都临时创建 ACP 会话，实时向 DSH 拉取最新的供应商、模型和倍率 |
| 第三方连接器 / 供应商 | 自动读取本机 DSH 桌面端配置，把 trae、workbuddy、opencode-go、qwenwork、codearts 等连接器以及自定义 `llm-pi-ai` 供应商一起接进 ACP |
| 可视化设置面板 | 按供应商分组的模型下拉框、按模型 ID 关键词搜索、显示模型名称/ID + 当前倍率；路径类字段可手填或自动检测 |
| 自动选择免费模型 | 开关启用后自动选择当前倍率为 0 的免费模型；支持指定优先候选模型（如 `deepseek-v4.1-flash`）并优先匹配当前倍率为 0 的同名模型；限流或调用失败时自动切换下一个免费模型 |
| 可用性提示 | 当前没有免费模型、优先候选当前都不免费、或发生自动切换时，设置面板与会话返回的 `warnings` / `autoFree` 都会给出明确提示 |
| 多会话并存 / 权限自动应答 / 取消 | 保留原有 ACP 能力 |

## 已验证情况（2026-12-28）

以下为开发与联调中的实测结果（2026-12 版 ZCode 桌面端 + DeepSeek Harness 内置 `dsh` 0.4.0-rc.1）：

- MCP 握手、`tools/list`、`resources/list`、`resources/read`（设置面板 UI 资源）均正常；
- `dsh_models` 实时返回 13 个供应商分组、345 个模型、17 个免费模型（首次拉取约 5.8 秒）；
- 倍率解析示例：`trae/deepseek-v4.1-flash` = `x0.06`；`workbuddy-global/deepseek-v4.1-flash` = `免费`；`qwenwork/deepseek-flash` = `x0.10`；`dsh-opencode-go/deepseek-v4.1-flash` = `x0.28`（按缓存与时段规则计算）；未暴露倍率的模型显示 `—`；
- 自动免费模型：开启 `autoSelectFreeModel` 并添加候选 `deepseek-v4.1-flash` 后，自动选中 `workbuddy-global/deepseek-v4.1-flash`（倍率 0）并成功完成 `dsh_run`；
- 自动切换：当优先候选指向失效的免费模型（返回 403）时，自动切换到下一个免费模型 `workbuddy/hy4.1-flash` 并成功完成，`warnings` 与 `autoFree.switched` 记录切换原因；
- 无免费模型场景：关闭第三方连接器仅保留内置供应商时，`availableFreeCount=0`，`dsh_run` 回退默认模型并在 `warnings` 中提示；
- 默认模型不可用回退：当默认模型是第三方连接器模型（如 `workbuddy-global/deepseek-v4.1-flash`）但第三方连接器已关闭时，自动改用内置 DeepSeek 模型并返回 `warnings`，不会直接报错；
- 多轮会话续接、设置读写（`dsh_settings_get` / `dsh_settings_save`）与自动连接的第三方连接器列表均正常。

## 环境要求

1. **ZCode 桌面端**（支持插件与 MCP Apps UI Surface 的版本；本插件在 2026-12 版 ZCode 上开发验证）。
2. **DeepSeek Harness 桌面端**已安装（内置 `dsh` 0.4.0-rc.1 及以上）。常见安装位置会被自动检测：
   - Windows：`%LOCALAPPDATA%\Programs\DeepSeek Harness\DeepSeek Harness.exe`、`C:\Program Files\DeepSeek Harness\DeepSeek Harness.exe`
   - 其他平台或自定义安装位置可在设置面板中手动填写可执行文件路径。
3. 插件 MCP 进程需要 `node`（PATH 中可用，Node 18+；DSH 自身由 Electron 内置 Node 运行，**不需要**额外满足 DSH 的 Node 版本要求）。

## 安装

### 方式一：从 GitHub 添加插件市场（推荐）

1. 打开 ZCode 的 **插件市场（Plugin Marketplace）**。
2. 点击 **添加 → 添加插件市场**。
3. 粘贴 GitHub 仓库地址或 `owner/repo`：
   - `https://github.com/qiujian444-dev/deepseek-harness-acp`
   - 或 `qiujian444-dev/deepseek-harness-acp`
4. 在 **个人 / Personal** 中找到市场 `deepseek-harness-acp-market`，打开 **DeepSeek Harness (ACP)**（中文名「DeepSeek Harness 调度」）并点击 **安装**。
5. 安装后可在 **设置 → 插件管理 → 已安装** 中确认已启用；从 GitHub 市场安装的插件 ID 为 `deepseek-harness-acp@deepseek-harness-acp-market`，安装缓存位于 `~/.zcode/cli/plugins/cache/deepseek-harness-acp-market/deepseek-harness-acp/<版本>/`。

### 方式二：本地目录安装（开发 / 离线）

仓库根目录包含 `marketplace.json`，可直接把克隆下来的仓库目录作为本地市场根：

```bash
git clone https://github.com/qiujian444-dev/deepseek-harness-acp.git
```

然后在 ZCode **插件市场 → 添加 → 添加插件市场** 中选择该目录即可。

> **关于插件自带的配置表单**：ZCode 原生插件配置表单只支持文本/数字/开关，无法渲染下拉框。因此本插件只保留了一个可选的「DeepSeek Harness 可执行文件」路径字段；**完整的可视化设置面板在会话的侧边栏面板启动器中打开**（点击「查看所有插件」找到「DeepSeek Harness 设置」，由插件 manifest 的 `ui.surfaces` 声明）。设置会保存到本机 `~/.deepseek-harness-acp/settings.json`，保存后下一次调用生效。

## 使用

### 1. 打开设置面板

安装并启用插件后，**新建一个会话**。在会话的侧边栏面板启动器中点击「查看所有插件」，选择 **DeepSeek Harness 设置**（由插件 manifest 的 `ui.surfaces` 声明；如果面板启动器已展示插件 UI 列表，也可直接选择）。面板内可以：

- 查看从 DSH 实时拉取的模型列表（按供应商分组，显示名称/ID 和当前倍率）；
- 搜索模型 ID 关键词筛选；
- 选择默认模型、默认推理强度；
- 配置第三方连接器加载开关；
- 打开「自动选择免费模型」开关，添加优先候选模型（如 `deepseek-v4.1-flash`），查看当前免费模型可用情况；
- 保存设置、刷新模型列表。

> 设置面板需要由 ZCode 宿主以 MCP Apps UI 方式打开（在会话中）。若你在普通浏览器中直接打开 `ui/settings.html`，会提示无法连接插件后端，这是正常现象。

### 2. 调用工具

在会话中让主 Agent 使用插件技能 `deepseek-harness-acp`，或直接调用 MCP 工具：

```jsonc
// 最简调用：使用设置里的默认模型
dsh_run({ "task": "帮我审查这个仓库并总结风险" })

// 多轮会话
dsh_run({ "task": "继续第二轮", "sessionId": "<上次返回的 sessionId>" })

// 显式指定供应商和模型（优先级高于自动免费模型）
dsh_run({ "task": "...", "provider": "deepseek-official", "model": "deepseek-v4-pro" })

// 查看当前实时模型目录、倍率、免费模型与自动免费选择计划
dsh_models({})
```

### 3. 自动选择免费模型

在设置面板打开 **「启用自动免费模型（倍率为 0）」** 后：

- `dsh_run` **未显式指定** `provider` / `model` 时，会自动从实时模型目录中选择当前倍率为 `0` 的免费模型；
- **优先候选模型**：面板中的候选列表按顺序匹配。比如添加 `deepseek-v4.1-flash` 后，会优先在所有供应商中寻找模型 ID 或显示名匹配、且当前倍率为 `0` 的免费模型（例如跨供应商匹配到 `workbuddy-global / deepseek-v4.1-flash`）；支持 `provider/model` 精确写法。
  - 若指定的候选当前都不是免费（倍率不为 0），但存在其他免费模型，则改用其他免费模型并给出警告；
  - 若当前一个倍率为 0 的免费模型都没有，则回退到设置中的默认模型，并在设置面板与会话返回中提示；
  - 若回退时默认模型在当前模型列表中也不存在（例如关闭第三方连接器、连接器或模型被移除），会自动改用内置 DeepSeek 模型或当前第一个可用模型，并在 `warnings` 中提示。
- **自动切换**：选中的免费模型如果被限流（429 / quota / usage limit 等）、鉴权失败或调用失败，会自动切换到下一个候选免费模型重试；返回结果的 `warnings`、`autoFree.switched` 会记录被切换的模型和原因；最多尝试次数由「最多尝试 / 自动切换次数」控制（1–10，默认 4）。
- 打开自动免费模型的同时如果在 `dsh_run` 中显式指定了 `provider` 或 `model`，则本次按显式指定调用，并在 `warnings` 中提示。
- `dsh_models` 的返回中始终包含 `autoFree` 计划（当前设置下会选谁、有哪些警告），方便主 Agent 在执行前预检。

### 4. 模型倍率（倍率）的来源

- **trae / workbuddy / qwenwork 等连接器**：DSH 连接器会在模型显示名或描述中附带当前倍率（如 `· x0.06`、`· x0.00`），插件直接读取并按当前显示值展示；
- **dsh-opencode-go**：ACP 不暴露倍率，插件按该连接器自身规则，从其刷新后的本地缓存 `~/.dsh/cache/dsh-opencode-go/go.models.json` 计算当前倍率（包括工作日/时段加价规则与免费模型判断）；
- **llm-pi-ai 自定义供应商**（opencode-go-extra、commandcode-goat、openscale-ai 等）：不带信用倍率信息，模型 ID/名称中明确包含 `free`/`:free` 的会标记为免费；
- 未提供倍率的模型显示为 `—`，不会被视为免费模型。

## 把 ZCode 作为主 Agent 派活（自动调用插件）

本插件的设计架构是：**ZCode 里的主 Agent 负责理解需求、拆解和验收；`deepseek-harness-acp` 插件负责把任务通过 ACP 派给本机 DeepSeek Harness 执行。** 不需要额外写调度程序，主 Agent 会根据技能说明自动调用插件的 MCP 工具。

### 准备

1. 插件已安装并启用（从 GitHub 市场安装的插件 ID 为 `deepseek-harness-acp@deepseek-harness-acp-market`）。
2. **新建一个任务/会话**：如果会话是在插件安装/更新前启动的，工具清单可能尚未刷新；新会话里主 Agent 才会完整加载 `deepseek-harness-acp` 技能和 `dsh_run` 等工具。
3. 在设置面板里确认配置。例如开启「自动选择免费模型」并添加候选 `deepseek-v4.1-flash` 后，主 Agent 调用 `dsh_run`（不传 `provider` / `model`）时会自动选当前免费的 `deepseek-v4.1-flash`；遇到限流或失败会自动切换，并把原因放进返回的 `warnings` / `autoFree`。

### 最简派活方式

在新会话里直接说：

> 用 deepseek-harness-acp 插件，让 DeepSeek Harness 在当前仓库里做一次只读代码审查：先列出主要风险，再给出改进建议，不要修改文件。完成后把 DSH 的结论、工具调用摘要和 warnings 汇总给我。

主 Agent 内部会自动完成：

```text
理解需求
  → 调用 dsh_run({ task: "...", cwd: "当前项目目录" })
  → DSH 在独立会话中执行，返回 { sessionId, text, toolCalls, usage, warnings, autoFree }
  → 主 Agent 把结果整理给用户
```

如果先想查看当前有哪些模型、倍率和免费模型，主 Agent 可先调用 `dsh_models`；想查看插件与 ACP 子进程状态可调用 `dsh_status`。

### 常用派活模板

**1. 多轮任务（自动用 `sessionId` 续接）**

> 让 DSH 先分析这个需求的实现方案，等我确认后，再让它按方案改代码并自己跑测试；每一步都要把结果告诉我。

主 Agent 第一轮 `dsh_run` 拿到 `sessionId`，后续调用 `dsh_run({ task: "...", sessionId: "..." })` 继续同一个 DSH 会话，上下文会保留。

**2. 指定某个供应商或模型**

> 让 DeepSeek Harness 用 `trae` 的 `deepseek-v4.1-flash` 回答：这个报错的根因是什么？

主 Agent 会调用：

```jsonc
dsh_run({
  "task": "...",
  "provider": "trae",
  "model": "deepseek-v4.1-flash"
})
```

显式指定 `provider` / `model` 会优先于自动免费模型；当前插件会给出一条说明性 warning。若只希望按设置自动选择免费模型，不要在 `dsh_run` 中传 `provider` / `model`。

**3. 多模型并行对比**

> 分别让 DSH 用 `trae/deepseek-v4.1-flash` 和 `workbuddy-global/deepseek-v4.1-flash` 独立回答同一个问题，然后对比两者差异，不要共享上下文。

主 Agent 会分别调用两次 `dsh_run`（不传同一个 `sessionId`），得到两个独立结果后做对比。

**4. 让 DSH 实际操作代码（注意写入冲突）**

> 让 DeepSeek Harness 在当前项目里实现 XXX 功能并运行相关测试；完成后把改动文件、测试结果和遗留问题汇总给我，不要提交 git。

`dsh_run` 的默认工作目录是当前 ZCode 项目目录，DSH 使用自己的权限/沙箱（默认 `workspace-write`，可在设置面板调整）。**避免主 Agent 和 DSH 同时修改同一批文件**——推荐让 DSH 先完成改动，主 Agent 再检查 `git diff`、运行验收并汇报。

### 让主 Agent 更“自动”地派活

ZCode 主 Agent 会根据技能描述判断何时调用。如果希望不必每次提醒，可在项目级或用户级 `AGENTS.md` 中加入类似路由规则：

```markdown
## DeepSeek Harness 派活规则
- 当用户要求“让另一个模型/DeepSeek Harness 做”、需要多模型对比、批量分析、代码审查或独立实现验证时，
  调用 `deepseek-harness-acp` 技能中的 `dsh_run` 工具派给本机 DSH。
- 未明确指定模型时不要传 provider/model，让插件按设置里的自动免费模型选择；
  需要指定时才传。
- 必须把 DSH 返回的 `warnings`、自动切换记录、`sessionId` 和工具调用摘要汇报给用户。
- 技术任务优先给 DSH 明确的验收条件；实现类任务让 DSH 先完成改动，再由主 Agent 验收。
```

### 一句话总结

新会话里用自然语言让 ZCode 主 Agent「调用 `deepseek-harness-acp` / 让 DeepSeek Harness 做……」即可；主 Agent 会自动通过 `dsh_run` 派活、用 `sessionId` 做多轮续接、用 `dsh_models` 查实时模型和倍率。若设置里开启了自动免费模型并配置了优先候选 `deepseek-v4.1-flash`，直接派活就会自动选中当前免费的 `workbuddy-global/deepseek-v4.1-flash`（免费）执行。

## 第三方连接器 / 供应商的加载方式

DeepSeek Harness 桌面端把第三方接入插件配置在用户本机：

- `~/.dsh/profiles/desktop/cordis.patch.yml`（各连接器的配置块，以及 `llm-pi-ai` 自定义供应商配置）
- `~/.dsh/profiles/desktop/node_modules/`（已安装的连接器插件包）

插件**运行时**读取这份本机配置，在 `~/.deepseek-harness-acp/runtime/connectors.patch.yml` 生成本地 ACP overlay patch，再把它传给 `dsh --profile acp --patch <生成文件>`，从而把以下类型的插件一起加载：

- 桌面端配置中 `llm-*` 的内置 LLM 供应商配置（如 `llm-pi-ai` 中的 `opencode-go` / `opencode-go-extra` / `commandcode-goat` / `openscale-ai`）；
- 带有 `model-provider` 等特征的本机第三方插件（如 `dsh-connect-trae`、`dsh-connect-workbuddy`、`dsh-qwenwork-connect`、`dsh-codearts`、`dsh-opencode-go`、`dsh-provider-qoder` 等）；
- 对声明了 `./acp` 入口的连接器（如 workbuddy）优先使用其 ACP 入口。

说明与注意事项：

- 生成的 `connectors.patch.yml` 只存在本机数据目录（文件权限尽量设为 `0600`），进程退出/重启时会清理，**不会写入仓库，也不会上传到网络**；其中可能包含你桌面端配置里的账号 ID 等非密钥字段，请勿分享该文件。
- 如果某个插件与你当前的 DSH 版本不兼容，DSH 会在 stderr 给出 warning（例如 qoder 插件被禁用），插件的 `dsh_models` / `dsh_status` 返回的 `connectorWarnings` 会包含这些提示。
- 若关闭设置面板中的「加载桌面端已配置的第三方供应商与模型」，则只使用 DSH 内置供应商（如 `deepseek-official`、`deepseek-account`）。
- 可通过设置面板的「额外 patch 文件」字段追加你自己的 `--patch` overlay（绝对路径，可重复传给 DSH）。

## 设置字段

设置保存在 `~/.deepseek-harness-acp/settings.json`（跨平台路径为 `$HOME/.deepseek-harness-acp/settings.json`；可用环境变量 `DSH_ACP_DATA_DIR` 覆盖数据目录）。

| 字段 | 默认 | 说明 |
|---|---|---|
| `harnessExe` | 空（自动检测） | DeepSeek Harness 可执行文件路径；也兼容旧环境变量 `DSH_HARNESS_EXE` |
| `dshBin` | 空（自动推导） | 可选的 dsh CLI 入口；留空推导为 `<安装目录>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js` |
| `defaultProvider` | `deepseek-official` | 默认模型供应商（未指定且未启用自动免费模型时） |
| `defaultModel` | `deepseek-v4-pro` | 默认模型 ID |
| `defaultReasoningEffort` | `high` | 默认推理强度：`off` / `low` / `high` / `max` |
| `permissionMode` | `workspace-write` | DSH 权限/沙箱模式：`read-only` / `workspace-write` / `danger-full-access` |
| `autoApprove` | `true` | 自动批准 DSH 的 `session/request_permission` 请求（allow-once / reject-once） |
| `extraPatch` | 空 | 额外 `--patch` 文件绝对路径（高级） |
| `timeoutMs` | `1800000` | `dsh_run` 默认超时毫秒数 |
| `includeThirdPartyConnectors` | `true` | 是否自动加载桌面端配置的第三方供应商/连接器 |
| `autoSelectFreeModel` | `false` | 是否启用自动选择免费模型 |
| `preferredFreeModels` | `[]` | 优先候选模型列表（按顺序匹配模型 ID / 显示名，支持 `provider/model`） |
| `maxAutoSwitchAttempts` | `4` | 自动免费模式下最多尝试/切换的免费模型数量（1–10） |

兼容的旧环境变量（当设置文件未定义对应键时生效）：`DSH_HARNESS_EXE`、`DSH_DSH_BIN`、`DSH_DEFAULT_PROVIDER`、`DSH_DEFAULT_MODEL`、`DSH_DEFAULT_REASONING_EFFORT`、`DSH_PERMISSION_MODE`、`DSH_AUTO_APPROVE`、`DSH_EXTRA_PATCH`、`DSH_TIMEOUT_MS`、`DSH_PROJECT_DIR`、`DSH_HOME`。

## MCP 工具参数速查

```ts
dsh_run {
  task: string,                 // 必填
  sessionId?: string,           // 续接会话
  cwd?: string,                 // 绝对路径；默认当前 ZCode 项目目录
  provider?: string,            // 显式指定时优先于自动免费模型
  model?: string,
  reasoningEffort?: 'off'|'low'|'high'|'max',
  timeoutMs?: number
}

dsh_models { cwd?: string }
// 返回：providers[]（含 id、name、models[]）、models[]（含 provider、id、name、
// displayName、description、multiplier、multiplierText、isFree、multiplierSource）、
// freeModels[]、autoFree{ enabled, availableFreeCount, selected, candidates, warnings }、
// connectors[]、connectorWarnings[]、fetchedAt

dsh_settings_get {}
dsh_settings_save { settings: { ...partialSettings } }

dsh_sessions { cwd?: string, cursor?: string }
dsh_session_close { sessionId: string }
dsh_cancel { sessionId: string }
dsh_status {}
```

### `dsh_run` 返回结构

```jsonc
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
  "warnings": ["…可选：自动切换/无免费模型/优先级说明…"],
  "autoFree": {
    "enabled": true,
    "active": true,
    "availableFreeCount": 17,
    "preferred": ["deepseek-v4.1-flash"],
    "matchedPreferred": ["deepseek-v4.1-flash"],
    "missingPreferred": [],
    "selected": { "provider": "workbuddy-global", "id": "deepseek-v4.1-flash", "multiplierText": "免费", "isFree": true },
    "candidates": ["…"],
    "switched": [{ "from": "…", "to": "…", "kind": "rate-limit", "reason": "…" }],
    "warnings": ["…"]
  }
}
```

主 Agent / 用户应留意 `warnings`：自动切换到其他免费模型、当前无免费模型而回退默认模型、或本次显式指定了模型时都会在这里说明。

## 常见问题与排查

- **设置面板找不到 / 显示连接失败**：设置面板是 ZCode 会话内的插件 UI Surface，请新建任务后在侧边栏的插件 UI 启动器中选择「DeepSeek Harness 设置」。同时确认插件已安装并在设置 → 插件管理中启用。
- **提示找不到 DeepSeek Harness**：在设置面板「运行环境与高级设置」中检查/填写可执行文件路径；常见路径见上文。也可以设置 `DSH_HARNESS_EXE` 环境变量。
- **第三方模型没有出现**：确认 DSH 桌面端本机配置存在 `~/.dsh/profiles/desktop/cordis.patch.yml` 及其 `node_modules` 中的连接器包；在设置面板点击「刷新模型」；`dsh_models` 的 `connectors` 与 `connectorWarnings` 会列出已加载插件和 DSH 的兼容性警告。
- **某个连接器被禁用 / 不兼容**：这是 DSH 自身的版本兼容检查结果，插件会在 `connectorWarnings` 里转述；需要升级该连接器或 DSH。
- **opencode-go 倍率与界面上不同**：插件按 `~/.dsh/cache/dsh-opencode-go/go.models.json` 的刷新时间与当前 UTC 时间计算当前倍率（包括时段加价）；DSH 刷新缓存后会更新。
- **模型显示「倍率 —」**：该供应商未在 DSH 中暴露倍率信息，插件不会把它当作免费模型。
- **自动免费模型开启后没有选到指定模型**：确认设置面板中该候选显示为可匹配的当前免费模型；候选只匹配当前倍率为 0 的模型，非免费的同名模型不会被选中，而是改选其他免费模型并提示。

## 目录结构

```text
.zcode-plugin/plugin.json   manifest（name/version/skills/mcpServers/ui.surfaces/userConfig）
.mcp.json                   MCP server 启动定义（node + ${CLAUDE_PLUGIN_ROOT}/scripts/mcp-server.mjs）
marketplace.json            插件市场清单
scripts/mcp-server.mjs      MCP stdio 服务器：工具、设置、MCP Apps 资源
scripts/acp-client.mjs      ACP JSON-RPC 客户端（spawn dsh --profile acp）
scripts/dsh-discovery.mjs   DSH 安装定位、桌面端连接器配置解析与本地 patch 生成
scripts/model-catalog.mjs   实时模型目录标准化、倍率解析/计算、自动免费模型计划
scripts/settings-store.mjs  设置读写（~/.deepseek-harness-acp/settings.json）
ui/settings.html            可视化设置面板（MCP Apps HTML UI）
skills/deepseek-harness-acp/SKILL.md
```

## 隐私与安全说明

- 本仓库**不包含**任何个人账号、API Key、Cookie、token 或本机绝对路径默认值。
- 插件运行时只在本机读取 DSH 的桌面端配置与缓存，用来生成临时 ACP patch 和本地模型目录；生成的临时文件位于本机用户目录 `~/.deepseek-harness-acp/`，不会提交到仓库、不会上传。
- 若你在本地修改设置，请勿把 `~/.deepseek-harness-acp/`、`~/.dsh/` 或含有账号信息的 `connectors.patch.yml` 提交到任何公开仓库。

## License

MIT
