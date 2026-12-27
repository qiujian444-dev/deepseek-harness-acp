#!/usr/bin/env node
/**
 * MCP stdio server for ZCode plugin `deepseek-harness-acp`.
 *
 * Speaks Model Context Protocol (newline-delimited JSON-RPC on stdin/stdout)
 * and exposes tools that drive DeepSeek Harness agents through the bundled
 * ACP server (`dsh --profile acp`).
 *
 * Also serves an MCP Apps settings panel (`ui://deepseek-harness-acp/settings`)
 * declared in `.zcode-plugin/plugin.json` under `ui.surfaces`: provider/model
 * dropdowns grouped by provider, live model/倍率 refresh, third-party connector
 * support and an auto-select-free-model switch.
 */

import { createInterface } from 'node:readline';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AcpClient } from './acp-client.mjs';
import {
  loadSettings,
  saveSettings,
  settingsFilePath,
  dataDir,
  startupKey,
} from './settings-store.mjs';
import {
  resolvePaths,
  generateConnectorPatch,
  cleanupPatchFile,
  expandPath,
} from './dsh-discovery.mjs';
import {
  normalizeCatalog,
  planAutoFree,
  parseModelValue,
  modelSummary,
} from './model-catalog.mjs';

const VERSION = '0.2.1';
const SERVER_NAME = 'deepseek-harness-acp';
const UI_URI = 'ui://deepseek-harness-acp/settings';
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_HTML_PATH = path.join(PLUGIN_ROOT, 'ui', 'settings.html');

// --------------------------------------------------------------------------
// Runtime / ACP client lifecycle
// --------------------------------------------------------------------------

let client = null;
let clientStartupKey = '';
let runtimeInfo = null;
const sessionInfo = new Map(); // sessionId -> { cwd, configOptions }

function desktopPatchStamp(paths) {
  try {
    if (!fs.existsSync(paths.desktopPatchPath)) return 'missing';
    const st = fs.statSync(paths.desktopPatchPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'error';
  }
}

function closeClient() {
  if (client) {
    try {
      client.close();
    } catch {}
    client = null;
  }
  clientStartupKey = '';
  if (runtimeInfo?.patchInfo?.patchPath) {
    cleanupPatchFile(runtimeInfo.patchInfo.patchPath);
  }
  sessionInfo.clear();
}

/**
 * Load current settings, resolve local DSH paths, regenerate the local
 * connector patch when needed, and (re)create the ACP client accordingly.
 */
function ensureRuntime() {
  const settings = loadSettings();
  const paths = resolvePaths(settings);
  const effectiveKey = `${startupKey(settings)}|${paths.exe}|${paths.binPath}|${desktopPatchStamp(paths)}`;

  if (client && clientStartupKey === effectiveKey && runtimeInfo) {
    client.cfg.autoApprove = settings.autoApprove;
    runtimeInfo.settings = settings;
    runtimeInfo.paths = paths;
    return runtimeInfo;
  }

  // Close the old connection *before* regenerating the patch file, because the
  // generated patch uses a stable local path.
  if (client) {
    try {
      client.close();
    } catch {}
    client = null;
    clientStartupKey = '';
    if (runtimeInfo?.patchInfo?.patchPath) cleanupPatchFile(runtimeInfo.patchInfo.patchPath);
    sessionInfo.clear();
  }

  const patchInfo = generateConnectorPatch(settings, paths);
  const patches = [];
  if (patchInfo.patchPath) patches.push(patchInfo.patchPath);
  if (settings.extraPatch) {
    const p = expandPath(settings.extraPatch);
    if (p) patches.push(p);
  }

  client = new AcpClient({
    exe: paths.exe,
    binPath: paths.binPath,
    projectDir: paths.projectDir,
    patches,
    autoApprove: settings.autoApprove,
    permissionMode: settings.permissionMode,
  });
  clientStartupKey = effectiveKey;
  runtimeInfo = { settings, paths, patchInfo };
  return runtimeInfo;
}

function getClient() {
  ensureRuntime();
  return client;
}

// --------------------------------------------------------------------------
// ACP helpers
// --------------------------------------------------------------------------

class Collector {
  constructor() {
    this.messages = []; // [{messageId, parts: []}]
    this.byId = new Map();
    this.thoughtChars = 0;
    this.tools = new Map();
    this.usage = null;
  }

  onUpdate(update) {
    if (!update || typeof update !== 'object') return;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const id = update.messageId ?? '(no-id)';
        const text = update.content && update.content.type === 'text' ? update.content.text : '';
        let m = this.byId.get(id);
        if (!m) {
          m = { messageId: id, parts: [] };
          this.byId.set(id, m);
          this.messages.push(m);
        }
        if (text) m.parts.push(text);
        break;
      }
      case 'agent_thought_chunk': {
        this.thoughtChars += update.content && update.content.text ? update.content.text.length : 0;
        break;
      }
      case 'tool_call': {
        this.tools.set(update.toolCallId, {
          toolCallId: update.toolCallId,
          title: update.title ?? '',
          kind: update.kind ?? '',
          status: update.status ?? 'in_progress',
        });
        break;
      }
      case 'tool_call_update': {
        const t = this.tools.get(update.toolCallId) || { toolCallId: update.toolCallId };
        if (update.status) t.status = update.status;
        this.tools.set(update.toolCallId, t);
        break;
      }
      case 'usage_update': {
        this.usage = { used: update.used, size: update.size };
        break;
      }
      default:
        break;
    }
  }

  summarize(stopReason) {
    const texts = this.messages
      .map((m) => m.parts.join(''))
      .filter((s) => s.trim() !== '');
    return {
      stopReason: stopReason ?? 'unknown',
      text: texts.length ? texts[texts.length - 1] : '',
      messages: this.messages.length,
      toolCalls: [...this.tools.values()],
      usage: this.usage,
      thoughtChars: this.thoughtChars,
    };
  }
}

function resolveCatalogModel(catalog, provider, model) {
  let choices = catalog.models;
  if (provider) choices = choices.filter((c) => c.provider === provider);
  if (model) choices = choices.filter((c) => c.model === model);
  if (choices.length === 0) {
    const sample = catalog.models
      .slice(0, 20)
      .map((c) => `${c.provider} / ${c.model}（${c.name}）`)
      .join('; ');
    throw new Error(
      `没有找到匹配的模型：provider=${provider ?? '(未指定)'} model=${model ?? '(未指定)'}。` +
        `可用模型示例（共 ${catalog.models.length} 个）：${sample}${catalog.models.length > 20 ? ' …' : ''}`
    );
  }
  // Exact match is unique per (provider, model); if only provider was supplied pick first.
  return choices.find((c) => (!provider || c.provider === provider) && (!model || c.model === model)) || choices[0];
}

/**
 * Choose a sensible fallback when a saved default model is no longer present
 * in the live catalog (for example, third-party connectors were disabled or a
 * connector/model was removed). Prefer the same provider, then DeepSeek's
 * built-in models, then anything available.
 */
function pickFallbackCatalogModel(catalog, wanted) {
  if (wanted.provider) {
    const sameProvider = catalog.models.filter((m) => m.provider === wanted.provider);
    if (sameProvider.length > 0) return sameProvider[0];
  }
  const preferred = [
    ['deepseek-official', 'deepseek-flash'],
    ['deepseek-official', 'deepseek-v4-pro'],
    ['deepseek-official', 'deepseek-v4-flash'],
  ];
  for (const [provider, model] of preferred) {
    const hit = catalog.models.find((m) => m.provider === provider && m.model === model);
    if (hit) return hit;
  }
  return (
    catalog.models.find((m) => m.provider === 'deepseek-official') ||
    catalog.models.find((m) => m.provider === 'deepseek-account') ||
    catalog.models[0] ||
    null
  );
}

/**
 * Apply a model + reasoning effort selection to a session.
 * `wanted` keys may be undefined to leave that aspect untouched.
 */
async function applyModelSelection(sessionId, configOptions, wanted, options = {}) {
  const c = getClient();
  const runtime = ensureRuntime();
  let opts = configOptions;
  const warnings = [];
  const needModel = wanted.provider || wanted.model;

  if (needModel) {
    const catalog = normalizeCatalog(opts, { paths: runtime.paths });
    let choice;
    try {
      choice = resolveCatalogModel(catalog, wanted.provider, wanted.model);
    } catch (err) {
      if (!options.fallbackOnMissing) throw err;
      choice = pickFallbackCatalogModel(catalog, wanted);
      if (!choice) throw err;
      warnings.push(
        `设置中的默认模型 ${wanted.provider ? wanted.provider + '/' : ''}${wanted.model ?? '(未指定)'} 当前不可用，已自动改用 ${choice.provider}/${choice.model}。`
      );
    }
    const modelOpt = (opts || []).find((o) => o.id === 'model');
    const current = parseModelValue(modelOpt?.currentValue);
    const already =
      current && current.provider === choice.provider && current.model === choice.model;
    if (modelOpt && !already) {
      const res = await c.request(
        'session/set_config_option',
        { sessionId, configId: 'model', value: choice.value },
        120000
      );
      opts = res?.configOptions ?? opts;
    }
  }

  const effort = wanted.reasoningEffort;
  if (effort) {
    const reOpt = (opts || []).find((o) => o.id === 'reasoning_effort');
    if (reOpt) {
      const allowed = (reOpt.options || []).map((o) => String(o.value));
      if (!allowed.includes(String(effort))) {
        if (options.allowEffortFallback) {
          const fallback = allowed.includes('high') ? 'high' : allowed[0];
          if (fallback) {
            warnings.push(`推理强度 ${effort} 对当前模型不可用，已使用 ${fallback}。`);
            if (String(reOpt.currentValue) !== String(fallback)) {
              const res = await c.request(
                'session/set_config_option',
                { sessionId, configId: 'reasoning_effort', value: String(fallback) },
                120000
              );
              opts = res?.configOptions ?? opts;
            }
          }
        } else {
          throw new Error(`reasoningEffort 不可用：${effort}。可选：${allowed.join(', ')}`);
        }
      } else if (String(reOpt.currentValue) !== String(effort)) {
        const res = await c.request(
          'session/set_config_option',
          { sessionId, configId: 'reasoning_effort', value: String(effort) },
          120000
        );
        opts = res?.configOptions ?? opts;
      }
    }
  }
  return { configOptions: opts, warnings };
}

async function findSessionById(sessionId) {
  let cursor;
  for (let i = 0; i < 25; i++) {
    const params = cursor ? { cursor } : {};
    const r = await getClient().request('session/list', params, 60000);
    const hit = (r?.sessions || []).find((s) => s.sessionId === sessionId);
    if (hit) return hit;
    if (!r?.nextCursor) break;
    cursor = r.nextCursor;
  }
  return null;
}

/** Make sure sessionId is active in this ACP connection (resume when needed). */
async function ensureActiveSession(sessionId, cwdArg) {
  const c = getClient();
  await c.ensureStarted();
  if (c.activeSessions.has(sessionId)) {
    const info = sessionInfo.get(sessionId) || {};
    return { cwd: info.cwd, configOptions: info.configOptions };
  }
  let cwd = cwdArg ? path.resolve(cwdArg) : sessionInfo.get(sessionId)?.cwd;
  if (!cwd) {
    const found = await findSessionById(sessionId);
    if (!found) {
      throw new Error(
        `找不到会话 ${sessionId}（可能在另一个连接中处于活动状态）。请先调 dsh_sessions 查看可恢复会话。`
      );
    }
    cwd = found.cwd;
  }
  const res = await c.request('session/resume', { sessionId, cwd, mcpServers: [] }, 120000);
  c.activeSessions.add(sessionId);
  sessionInfo.set(sessionId, { cwd, configOptions: res?.configOptions ?? null });
  return { cwd, configOptions: res?.configOptions ?? null };
}

async function createSession(cwdArg) {
  const c = getClient();
  await c.ensureStarted();
  const runtime = ensureRuntime();
  const cwd = cwdArg ? path.resolve(cwdArg) : runtime.paths.projectDir;
  if (!path.isAbsolute(cwd)) throw new Error(`cwd 必须是绝对路径：${cwd}`);
  const res = await c.request('session/new', { cwd, mcpServers: [] }, 120000);
  c.activeSessions.add(res.sessionId);
  sessionInfo.set(res.sessionId, { cwd, configOptions: res?.configOptions ?? null });
  return { sessionId: res.sessionId, cwd, configOptions: res?.configOptions ?? null };
}

async function fetchLiveConfigOptions(cwdArg) {
  const s = await createSession(cwdArg);
  try {
    return { configOptions: s.configOptions, cwd: s.cwd };
  } finally {
    try {
      await getClient().request('session/close', { sessionId: s.sessionId }, 60000);
    } catch {}
    const c = getClient();
    if (c) c.activeSessions.delete(s.sessionId);
    sessionInfo.delete(s.sessionId);
  }
}

async function promptSession(sessionId, task, timeoutMs) {
  const c = getClient();
  const collector = new Collector();
  c.collectors.set(sessionId, collector);
  try {
    const res = await c.request(
      'session/prompt',
      { sessionId, prompt: [{ type: 'text', text: task }] },
      timeoutMs
    );
    return collector.summarize(res?.stopReason);
  } catch (e) {
    if (/超时|timeout/i.test(String(e?.message || ''))) {
      try {
        c.notify('session/cancel', { sessionId });
      } catch {}
    }
    throw e;
  } finally {
    c.collectors.delete(sessionId);
  }
}

function classifyPromptFailure(message) {
  const s = String(message || '').toLowerCase();
  if (/超时|timed?\s*out|timeout/.test(s)) return 'timeout';
  if (/cancel|取消/.test(s)) return 'cancelled';
  if (
    /429|rate.?limit|too many requests|usage limit|quota|额度|限流|超限|exceeded|limit reached|overloaded|insufficient/.test(
      s
    )
  ) {
    return 'rate-limit';
  }
  if (/unauthor|401|403|authenticat|invalid api key|credential|forbidden/.test(s)) return 'auth';
  if (/unknown model|没有找到匹配|invalid params|model option/.test(s)) return 'config';
  return 'failure';
}

function kindLabel(kind) {
  return (
    {
      'rate-limit': '限流/额度',
      auth: '鉴权失败',
      failure: '调用失败',
      config: '模型配置错误',
      selection: '切换模型失败',
      timeout: '超时',
      cancelled: '已取消',
    }[kind] || '调用失败'
  );
}

function shortError(message, max = 280) {
  const s = String(message || '')
    .replace(/^ACP\s+\S+\s+失败：/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function isRetryableFailure(kind) {
  return kind === 'rate-limit' || kind === 'failure' || kind === 'auth' || kind === 'selection';
}

function normalizeTriedError(err) {
  const msg = String(err?.message ?? err ?? '');
  return { kind: classifyPromptFailure(msg), reason: shortError(msg) };
}

function textResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

// --------------------------------------------------------------------------
// MCP tool handlers
// --------------------------------------------------------------------------

async function toolDshRun(args) {
  const task = String(args.task ?? '').trim();
  if (!task) throw new Error('task 不能为空');

  const runtime = ensureRuntime();
  const settings = runtime.settings;

  const sessionIdArg = args.sessionId ? String(args.sessionId).trim() : '';
  const cwdArg = args.cwd ? String(args.cwd) : '';
  const timeoutMs = Number(args.timeoutMs) > 0 ? Number(args.timeoutMs) : settings.timeoutMs;
  const hasExplicitModel = Boolean(args.provider || args.model);

  let sessionId;
  let cwd;
  let configOptions;
  let created = false;

  if (sessionIdArg) {
    const active = await ensureActiveSession(sessionIdArg, cwdArg);
    sessionId = sessionIdArg;
    cwd = active.cwd || runtime.paths.projectDir;
    configOptions = active.configOptions;
  } else {
    const s = await createSession(cwdArg);
    sessionId = s.sessionId;
    cwd = s.cwd;
    configOptions = s.configOptions;
    created = true;
  }

  if (!configOptions) {
    const live = await fetchLiveConfigOptions(cwd);
    configOptions = live.configOptions;
  }

  const autoMode = Boolean(settings.autoSelectFreeModel) && !hasExplicitModel;
  const baseWanted = {
    provider: args.provider ?? (created ? settings.defaultProvider : undefined),
    model: args.model ?? (created ? settings.defaultModel : undefined),
    reasoningEffort:
      args.reasoningEffort ?? (created || autoMode ? settings.defaultReasoningEffort : undefined),
  };

  const warnings = [];
  const autoFreeInfo = {
    enabled: Boolean(settings.autoSelectFreeModel),
    active: false,
    availableFreeCount: 0,
    preferred: settings.preferredFreeModels,
    matchedPreferred: [],
    missingPreferred: [],
    selected: null,
    candidates: [],
    switched: [],
    warnings: [],
  };

  const runPrompt = async (selectionWanted, allowEffortFallback, fallbackOnMissing) => {
    const applied = await applyModelSelection(sessionId, configOptions, selectionWanted, {
      allowEffortFallback,
      fallbackOnMissing,
    });
    configOptions = applied.configOptions;
    sessionInfo.set(sessionId, { ...(sessionInfo.get(sessionId) || {}), cwd, configOptions });
    warnings.push(...applied.warnings);
    return promptSession(sessionId, task, timeoutMs);
  };

  if (!autoMode) {
    // Explicit provider/model override or auto-free disabled: use requested/default model.
    if (settings.autoSelectFreeModel && hasExplicitModel) {
      warnings.push('已启用自动选择免费模型，但本次显式指定了 provider/model，按显式指定的模型调用。');
    }
    const summary = await runPrompt(baseWanted, false, created && !hasExplicitModel);
    if (settings.autoSelectFreeModel) {
      const catalog0 = normalizeCatalog(configOptions, { paths: runtime.paths });
      const plan = planAutoFree(catalog0, settings);
      autoFreeInfo.availableFreeCount = plan.availableFreeCount;
    }
    autoFreeInfo.warnings = warnings.slice();
    return textResult({
      ok: true,
      sessionId,
      created,
      ...summary,
      warnings,
      autoFree: autoFreeInfo,
    });
  }

  // --- Auto-select-free-model mode ---------------------------------------
  const catalog = normalizeCatalog(configOptions, { paths: runtime.paths });
  const plan = planAutoFree(catalog, settings);
  autoFreeInfo.availableFreeCount = plan.availableFreeCount;
  autoFreeInfo.preferred = plan.preferred;
  autoFreeInfo.matchedPreferred = plan.matchedPreferred;
  autoFreeInfo.missingPreferred = plan.missingPreferred;
  autoFreeInfo.candidates = plan.candidates.slice(0, settings.maxAutoSwitchAttempts);
  warnings.push(...plan.warnings);

  if (plan.availableFreeCount === 0 || !plan.selected) {
    // No free model available: warn and fall back to the default model.
    const summary = await runPrompt(baseWanted, true, created && !hasExplicitModel);
    autoFreeInfo.active = false;
    autoFreeInfo.warnings = warnings.slice();
    return textResult({
      ok: true,
      sessionId,
      created,
      ...summary,
      warnings,
      autoFree: autoFreeInfo,
    });
  }

  const candidates = plan.candidates.slice(0, settings.maxAutoSwitchAttempts);
  const attempts = [];
  autoFreeInfo.active = true;

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    let phase = 'selection';
    try {
      // If a previous failure killed the ACP child, reconnect + resume.
      if (i > 0) {
        ensureRuntime();
        if (!getClient().proc) {
          const active = await ensureActiveSession(sessionId, cwd);
          configOptions = active.configOptions || configOptions;
          if (!configOptions) {
            const live = await fetchLiveConfigOptions(cwd);
            configOptions = live.configOptions;
          }
        }
      }
      phase = 'selection';
      const chosen = {
        provider: cand.provider,
        model: cand.id,
        reasoningEffort: args.reasoningEffort ?? settings.defaultReasoningEffort,
      };
      const applied = await applyModelSelection(sessionId, configOptions, chosen, {
        allowEffortFallback: true,
      });
      configOptions = applied.configOptions;
      sessionInfo.set(sessionId, { ...(sessionInfo.get(sessionId) || {}), cwd, configOptions });
      warnings.push(...applied.warnings);

      phase = 'prompt';
      const summary = await promptSession(sessionId, task, timeoutMs);

      autoFreeInfo.selected = modelSummary(cand);
      autoFreeInfo.warnings = warnings.slice();
      return textResult({
        ok: true,
        sessionId,
        created,
        ...summary,
        warnings,
        autoFree: autoFreeInfo,
      });
    } catch (err) {
      const info = normalizeTriedError(err);
      const kind = phase === 'selection' ? 'selection' : info.kind;
      const entry = {
        provider: cand.provider,
        model: cand.id,
        multiplierText: cand.multiplierText,
        kind,
        reason: info.reason,
      };
      attempts.push(entry);

      const next = candidates[i + 1];
      const canRetry =
        Boolean(next) && (phase === 'selection' || isRetryableFailure(kind));
      if (!canRetry) {
        const details = attempts
          .map(
            (a) =>
              `${a.provider}/${a.model}（${a.multiplierText}）: ${kindLabel(a.kind)} - ${a.reason}`
          )
          .join('；');
        if (kind === 'timeout' || kind === 'cancelled') {
          throw new Error(`调用${kindLabel(kind)}：${info.reason}`);
        }
        throw new Error(`自动免费模型模式：已尝试 ${attempts.length} 个免费模型仍失败。${details}`);
      }

      const fromLabel = `${cand.provider}/${cand.id}`;
      const toLabel = `${next.provider}/${next.id}`;
      const switchNote = `模型 ${fromLabel}（倍率 ${cand.multiplierText}）${kindLabel(kind)}（${info.reason}），已自动切换到 ${toLabel}（倍率 ${next.multiplierText}）。`;
      warnings.push(switchNote);
      autoFreeInfo.switched.push({
        from: fromLabel,
        to: toLabel,
        kind,
        reason: info.reason,
        at: new Date().toISOString(),
      });
      continue;
    }
  }

  throw new Error('自动免费模型模式：没有可尝试的免费模型。');
}

async function toolDshSessions(args) {
  const c = getClient();
  await c.ensureStarted();
  const params = {};
  if (args.cwd) params.cwd = path.resolve(String(args.cwd));
  if (args.cursor) params.cursor = String(args.cursor);
  const res = await c.request('session/list', params, 60000);
  return textResult({
    ok: true,
    sessions: res?.sessions ?? [],
    nextCursor: res?.nextCursor ?? null,
    hint: '会话若在本连接中处于活动状态，不会出现在 session/list 结果中。',
  });
}

async function toolDshModels(args) {
  const runtime = ensureRuntime();
  const c = getClient();
  await c.ensureStarted();
  const s = await createSession(args.cwd ? String(args.cwd) : undefined);
  try {
    const catalog = normalizeCatalog(s.configOptions, { paths: runtime.paths });
    const plan = planAutoFree(catalog, runtime.settings);
    const connectors = runtime.patchInfo?.connectors ?? [];
    const connectorWarnings = [
      ...(runtime.patchInfo?.warnings ?? []),
      ...c.getStderrWarnings(),
    ];
    return textResult({
      ok: true,
      sessionId: s.sessionId,
      cwd: s.cwd,
      version: VERSION,
      defaults: {
        provider: runtime.settings.defaultProvider,
        model: runtime.settings.defaultModel,
        reasoningEffort: runtime.settings.defaultReasoningEffort,
      },
      autoSelectFreeModel: runtime.settings.autoSelectFreeModel,
      preferredFreeModels: runtime.settings.preferredFreeModels,
      fetchedAt: catalog.fetchedAt,
      ...catalog,
      autoFree: plan,
      connectors,
      connectorWarnings,
      hint:
        '模型列表与倍率均为本次实时从 DeepSeek Harness 拉取；倍率来自连接器模型名或 dsh-opencode-go 缓存计算，未提供倍率的模型显示为 —。',
    });
  } finally {
    try {
      await getClient().request('session/close', { sessionId: s.sessionId }, 60000);
    } catch {}
    const cc = getClient();
    if (cc) cc.activeSessions.delete(s.sessionId);
    sessionInfo.delete(s.sessionId);
  }
}

async function toolDshSessionClose(args) {
  const sessionId = String(args.sessionId ?? '').trim();
  if (!sessionId) throw new Error('sessionId 不能为空');
  const c = getClient();
  await c.ensureStarted();
  await c.request('session/close', { sessionId }, 60000);
  c.activeSessions.delete(sessionId);
  sessionInfo.delete(sessionId);
  return textResult({ ok: true, sessionId, closed: true });
}

async function toolDshCancel(args) {
  const sessionId = String(args.sessionId ?? '').trim();
  if (!sessionId) throw new Error('sessionId 不能为空');
  if (client && client.proc) {
    client.notify('session/cancel', { sessionId });
  }
  return textResult({ ok: true, sessionId, cancelled: true });
}

async function toolDshStatus() {
  const runtime = ensureRuntime();
  const c = client;
  return textResult({
    ok: true,
    version: VERSION,
    exe: {
      path: runtime.paths.exe || null,
      exists: runtime.paths.exeExists,
      configured: runtime.paths.configuredExe || null,
      detected: runtime.paths.detectedExe || null,
    },
    dshBin: {
      path: runtime.paths.binPath || null,
      exists: runtime.paths.binExists,
      isAsar: runtime.paths.binIsAsar,
    },
    dshHome: runtime.paths.dshHome,
    desktopPatch: runtime.paths.desktopPatchPath,
    projectDir: runtime.paths.projectDir,
    settingsPath: settingsFilePath(),
    defaultModel: {
      provider: runtime.settings.defaultProvider,
      model: runtime.settings.defaultModel,
      reasoningEffort: runtime.settings.defaultReasoningEffort,
    },
    autoFree: {
      enabled: runtime.settings.autoSelectFreeModel,
      preferredFreeModels: runtime.settings.preferredFreeModels,
      maxAutoSwitchAttempts: runtime.settings.maxAutoSwitchAttempts,
    },
    connectors: runtime.patchInfo?.connectors ?? [],
    connectorWarnings: runtime.patchInfo?.warnings ?? [],
    acp: {
      running: Boolean(c && c.proc),
      activeSessions: c ? [...c.activeSessions] : [],
      stderrWarnings: c ? c.getStderrWarnings() : [],
    },
    env: {
      permissionMode: runtime.settings.permissionMode,
      autoApprove: runtime.settings.autoApprove,
      includeThirdPartyConnectors: runtime.settings.includeThirdPartyConnectors,
      extraPatch: runtime.settings.extraPatch || null,
      timeoutMs: runtime.settings.timeoutMs,
    },
  });
}

async function toolDshSettingsGet() {
  const runtime = ensureRuntime();
  const connectorWarnings = [...(runtime.patchInfo?.warnings ?? [])];
  return textResult({
    ok: true,
    version: VERSION,
    settings: runtime.settings,
    settingsPath: settingsFilePath(),
    dataDir: dataDir(),
    paths: {
      exe: runtime.paths.exe || '',
      exeExists: runtime.paths.exeExists,
      configuredExe: runtime.paths.configuredExe || '',
      detectedExe: runtime.paths.detectedExe || '',
      binPath: runtime.paths.binPath || '',
      binExists: runtime.paths.binExists,
      projectDir: runtime.paths.projectDir,
      desktopPatchPath: runtime.paths.desktopPatchPath,
      dshHome: runtime.paths.dshHome,
    },
    connectors: runtime.patchInfo?.connectors ?? [],
    connectorWarnings,
    ui: {
      resourceUri: UI_URI,
      howToOpen:
        '在 ZCode 会话的侧边栏「插件 UI」启动器中选择 DeepSeek Harness 设置；也可以直接调用本工具读取配置。',
    },
  });
}

async function toolDshSettingsSave(args) {
  const patch = args && typeof args.settings === 'object' && args.settings ? args.settings : args;
  const runtimeBefore = ensureRuntime();
  const beforeKey = startupKey(runtimeBefore.settings);
  const saved = saveSettings(patch);
  const afterKey = startupKey(saved);
  let restarted = false;
  if (afterKey !== beforeKey) {
    closeClient();
    restarted = true;
  }
  // Apply non-startup toggles to the existing client if still running.
  if (!restarted && client) {
    client.cfg.autoApprove = saved.autoApprove;
  }
  return textResult({
    ok: true,
    saved: true,
    settings: saved,
    settingsPath: settingsFilePath(),
    requiresRestart: false,
    clientReset: restarted,
    note: restarted
      ? '已保存。运行环境相关设置变更会在下一次调用时重启 ACP 子进程生效。'
      : '已保存，下一次 dsh_run 调用立即生效。',
  });
}

// --------------------------------------------------------------------------
// MCP resources (MCP Apps settings UI)
// --------------------------------------------------------------------------

function readUiHtml() {
  return fs.readFileSync(UI_HTML_PATH, 'utf8');
}

function handleResourceList() {
  return {
    resources: [
      {
        uri: UI_URI,
        name: 'DeepSeek Harness 设置',
        description:
          '可视化设置面板：实时拉取 DSH 供应商/模型下拉、倍率展示、第三方连接器与自动免费模型。',
        mimeType: 'text/html;profile=mcp-app',
      },
    ],
  };
}

function handleResourceRead(params) {
  const uri = String(params?.uri ?? '');
  if (uri !== UI_URI) {
    const err = new Error(`未知资源：${uri}`);
    err.code = -32002;
    throw err;
  }
  return {
    contents: [
      {
        uri: UI_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: readUiHtml(),
        _meta: {
          ui: {
            prefersBorder: true,
          },
        },
      },
    ],
  };
}

// --------------------------------------------------------------------------
// MCP tool definitions
// --------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'dsh_run',
    description:
      '在 DeepSeek Harness（ACP 会话）里执行一个任务：发送一条 prompt 并等待完成，返回最终回答 text、sessionId、工具调用摘要与 usage。默认新建会话；传 sessionId 可续接同一会话做多轮。可指定 provider/model/reasoningEffort，默认取插件设置。启用「自动选择免费模型」后（且未显式指定 provider/model），会自动选择倍率为 0 的免费模型，优先匹配设置中的候选模型；遇到限流或调用失败会自动切换下一个免费模型，并在返回的 warnings/autoFree 中给出提示。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '任务文本（发给 DeepSeek Harness 的 prompt）' },
        sessionId: { type: 'string', description: '可选：已存在的 sessionId（续接会话）' },
        cwd: { type: 'string', description: '可选：会话工作目录（绝对路径）；默认当前 ZCode 项目目录' },
        provider: {
          type: 'string',
          description:
            '可选：供应商 id（如 deepseek-official / trae / workbuddy-global / dsh-opencode-go）。显式指定时优先于自动免费模型。',
        },
        model: {
          type: 'string',
          description:
            '可选：模型 id（如 deepseek-v4-pro / deepseek-v4.1-flash）。显式指定时优先于自动免费模型。',
        },
        reasoningEffort: { type: 'string', enum: ['off', 'low', 'high', 'max'], description: '可选：推理强度' },
        timeoutMs: { type: 'number', description: '可选：等待 prompt 完成的超时毫秒数（默认取设置，1800000）' },
      },
      required: ['task'],
    },
  },
  {
    name: 'dsh_sessions',
    description: '列出持久化的 DeepSeek Harness 会话（ACP session/list）。可按 cwd 过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '可选：只列某个工作目录下的会话（绝对路径）' },
        cursor: { type: 'string', description: '可选：分页游标' },
      },
    },
  },
  {
    name: 'dsh_models',
    description:
      '实时列出 DeepSeek Harness 当前可用的供应商/模型、分组名称、倍率（multiplier / multiplierText / isFree）与 reasoningEffort 选项。会临时建一个会话向 DSH 拉取最新配置后立即关闭；包含桌面端已安装的第三方连接器（trae、workbuddy、opencode-go、qwenwork 等）与 llm-pi-ai 供应商。同时返回 autoFree 计划（当前设置下自动免费模型会选谁、有哪些警告）。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '可选：临时会话的工作目录（绝对路径）' },
      },
    },
  },
  {
    name: 'dsh_settings_get',
    description:
      '读取当前插件设置、本地路径检测结果、已加载的第三方连接器列表与设置面板打开方式。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'dsh_settings_save',
    description:
      '保存插件设置（部分更新即可，会合并到现有设置并写入本地 ~/.deepseek-harness-acp/settings.json）。设置面板通过此工具持久化选择。',
    inputSchema: {
      type: 'object',
      properties: {
        settings: {
          type: 'object',
          description: '要保存的设置字段（可部分）',
          properties: {
            harnessExe: { type: 'string' },
            dshBin: { type: 'string' },
            defaultProvider: { type: 'string' },
            defaultModel: { type: 'string' },
            defaultReasoningEffort: { type: 'string', enum: ['off', 'low', 'high', 'max'] },
            permissionMode: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
            autoApprove: { type: 'boolean' },
            extraPatch: { type: 'string' },
            timeoutMs: { type: 'number' },
            includeThirdPartyConnectors: { type: 'boolean' },
            autoSelectFreeModel: { type: 'boolean' },
            preferredFreeModels: { type: 'array', items: { type: 'string' } },
            maxAutoSwitchAttempts: { type: 'number' },
          },
        },
      },
    },
  },
  {
    name: 'dsh_session_close',
    description: '关闭（ACP session/close）一个会话。会话仍保留在持久化列表里，可再次 resume。',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: '要关闭的 sessionId' } },
      required: ['sessionId'],
    },
  },
  {
    name: 'dsh_cancel',
    description: '向某个会话发送 session/cancel 通知，取消其正在执行的 prompt。',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: '要取消的 sessionId' } },
      required: ['sessionId'],
    },
  },
  {
    name: 'dsh_status',
    description:
      '查看插件配置与 ACP 子进程状态：exe 路径是否存在、默认 provider/model、第三方连接器、自动免费模型设置、活动会话等。',
    inputSchema: { type: 'object', properties: {} },
  },
];

const HANDLERS = {
  dsh_run: toolDshRun,
  dsh_sessions: toolDshSessions,
  dsh_models: toolDshModels,
  dsh_settings_get: toolDshSettingsGet,
  dsh_settings_save: toolDshSettingsSave,
  dsh_session_close: toolDshSessionClose,
  dsh_cancel: toolDshCancel,
  dsh_status: toolDshStatus,
};

// --------------------------------------------------------------------------
// MCP JSON-RPC over stdio
// --------------------------------------------------------------------------

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  // Notifications carry no id; ignore (notifications/initialized, etc.)
  if (msg.id === undefined || msg.id === null) return;

  const { id, method, params } = msg;
  try {
    if (method === 'initialize') {
      const proto = params?.protocolVersion ?? '2025-06-18';
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: proto,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: SERVER_NAME, version: VERSION },
        },
      });
      return;
    }
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'resources/list') {
      send({ jsonrpc: '2.0', id, result: handleResourceList() });
      return;
    }
    if (method === 'resources/templates/list') {
      send({ jsonrpc: '2.0', id, result: { resourceTemplates: [] } });
      return;
    }
    if (method === 'resources/read') {
      send({ jsonrpc: '2.0', id, result: handleResourceRead(params) });
      return;
    }
    if (method === 'resources/subscribe' || method === 'resources/unsubscribe') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const fn = HANDLERS[name];
      if (!fn) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `未知工具：${name}。可用：${Object.keys(HANDLERS).join(', ')}` }],
            isError: true,
          },
        });
        return;
      }
      try {
        const result = await fn(params?.arguments ?? {});
        send({ jsonrpc: '2.0', id, result });
      } catch (err) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `错误：${err?.message ?? String(err)}` }],
            isError: true,
          },
        });
      }
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: err?.code ?? -32603, message: err?.message ?? String(err) },
    });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  // Fire and forget so a long-running dsh_run does not block dsh_cancel etc.
  handleMessage(msg).catch((err) => {
    process.stderr.write('[dsh-acp] message handler error: ' + (err?.message ?? err) + '\n');
  });
});

function shutdown() {
  closeClient();
  process.exit(0);
}
rl.on('close', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => {
  try {
    closeClient();
  } catch {}
});
