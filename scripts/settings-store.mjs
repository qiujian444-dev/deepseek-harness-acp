/**
 * Settings storage for the `deepseek-harness-acp` plugin.
 *
 * Settings live in a small JSON file under the user's home directory:
 *   ~/.deepseek-harness-acp/settings.json   (override dir: DSH_ACP_DATA_DIR)
 *
 * The file is local-only and is never committed to the repository. Legacy
 * environment variables (from an older .mcp.json / userConfig) are still read
 * as a fallback when the settings file does not define a key.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULTS = Object.freeze({
  harnessExe: '',
  dshBin: '',
  defaultProvider: 'deepseek-official',
  defaultModel: 'deepseek-v4-pro',
  defaultReasoningEffort: 'high',
  permissionMode: 'workspace-write',
  autoApprove: true,
  extraPatch: '',
  timeoutMs: 1800000,
  includeThirdPartyConnectors: true,
  autoSelectFreeModel: false,
  preferredFreeModels: [],
  maxAutoSwitchAttempts: 4,
});

const STRING_KEYS = new Set([
  'harnessExe',
  'dshBin',
  'defaultProvider',
  'defaultModel',
  'defaultReasoningEffort',
  'permissionMode',
  'extraPatch',
]);
const BOOL_KEYS = new Set(['autoApprove', 'includeThirdPartyConnectors', 'autoSelectFreeModel']);

export function dataDir() {
  const override = process.env.DSH_ACP_DATA_DIR;
  if (override && override.trim()) return path.resolve(override.trim());
  return path.join(os.homedir(), '.deepseek-harness-acp');
}

export function settingsFilePath() {
  return path.join(dataDir(), 'settings.json');
}

function envStr(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
  if (!s || s.includes('${')) return undefined;
  return s;
}

function envBool(name) {
  const s = envStr(name);
  if (s === undefined) return undefined;
  return !/^(false|0|no|off)$/i.test(s);
}

/** Legacy/optional environment fallback. Only keys actually set are present. */
function envLayer() {
  const out = {};
  const map = {
    DSH_HARNESS_EXE: 'harnessExe',
    DSH_DSH_BIN: 'dshBin',
    DSH_DEFAULT_PROVIDER: 'defaultProvider',
    DSH_DEFAULT_MODEL: 'defaultModel',
    DSH_DEFAULT_REASONING_EFFORT: 'defaultReasoningEffort',
    DSH_PERMISSION_MODE: 'permissionMode',
    DSH_EXTRA_PATCH: 'extraPatch',
  };
  for (const [envName, key] of Object.entries(map)) {
    const v = envStr(envName);
    if (v !== undefined) out[key] = v;
  }
  const autoApprove = envBool('DSH_AUTO_APPROVE');
  if (autoApprove !== undefined) out.autoApprove = autoApprove;
  const timeout = Number(envStr('DSH_TIMEOUT_MS'));
  if (Number.isFinite(timeout) && timeout > 0) out.timeoutMs = timeout;
  return out;
}

function readStoredRaw() {
  const file = settingsFilePath();
  try {
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    process.stderr.write(`[dsh-acp] 读取设置文件失败（${file}）：${err?.message ?? err}\n`);
    return {};
  }
}

function normalizePreferredModels(value) {
  let arr = value;
  if (typeof arr === 'string') arr = arr.split(/[\n,，;；]+/);
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= 64) break;
  }
  return out;
}

function normalizeSettings(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};

  for (const key of STRING_KEYS) {
    const fallback = DEFAULTS[key];
    const v = src[key];
    out[key] = typeof v === 'string' ? v.trim() : fallback;
  }
  for (const key of BOOL_KEYS) {
    const v = src[key];
    if (typeof v === 'boolean') out[key] = v;
    else if (typeof v === 'string') out[key] = !/^(false|0|no|off|)$/i.test(v.trim());
    else out[key] = DEFAULTS[key];
  }

  const pm = out.permissionMode;
  out.permissionMode = ['read-only', 'workspace-write', 'danger-full-access'].includes(pm)
    ? pm
    : DEFAULTS.permissionMode;

  if (!['off', 'low', 'high', 'max'].includes(out.defaultReasoningEffort)) {
    out.defaultReasoningEffort = DEFAULTS.defaultReasoningEffort;
  }
  if (!out.defaultProvider) out.defaultProvider = DEFAULTS.defaultProvider;
  if (!out.defaultModel) out.defaultModel = DEFAULTS.defaultModel;

  const timeout = Number(src.timeoutMs);
  out.timeoutMs =
    Number.isFinite(timeout) && timeout >= 1000 && timeout <= 86_400_000
      ? Math.floor(timeout)
      : DEFAULTS.timeoutMs;

  out.preferredFreeModels = normalizePreferredModels(src.preferredFreeModels);

  const attempts = Number(src.maxAutoSwitchAttempts);
  out.maxAutoSwitchAttempts =
    Number.isInteger(attempts) && attempts >= 1 && attempts <= 10
      ? attempts
      : DEFAULTS.maxAutoSwitchAttempts;

  return out;
}

/** Read the effective settings (defaults <- env fallback <- stored file). */
export function loadSettings() {
  const merged = { ...DEFAULTS, ...envLayer(), ...readStoredRaw() };
  return normalizeSettings(merged);
}

/** Load only what the user explicitly stored (used to decide client restart). */
export function readStoredSettings() {
  return readStoredRaw();
}

/**
 * Merge a partial patch into the stored settings, validate, and write atomically.
 * Returns the saved effective settings.
 */
export function saveSettings(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('设置必须是一个对象');
  }
  const current = { ...DEFAULTS, ...envLayer(), ...readStoredRaw() };
  const merged = { ...current, ...patch };
  // Accept commas/newlines for preferredFreeModels from simple clients.
  merged.preferredFreeModels = normalizePreferredModels(merged.preferredFreeModels);
  const normalized = normalizeSettings(merged);

  const file = settingsFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
  return normalized;
}

/** Settings keys whose change requires restarting the ACP child process. */
export function startupKey(settings) {
  return JSON.stringify({
    harnessExe: settings.harnessExe,
    dshBin: settings.dshBin,
    permissionMode: settings.permissionMode,
    includeThirdPartyConnectors: settings.includeThirdPartyConnectors,
    extraPatch: settings.extraPatch,
  });
}

export function settingsSummary(settings) {
  return {
    defaultProvider: settings.defaultProvider,
    defaultModel: settings.defaultModel,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    autoSelectFreeModel: settings.autoSelectFreeModel,
    preferredFreeModels: settings.preferredFreeModels,
    includeThirdPartyConnectors: settings.includeThirdPartyConnectors,
  };
}
