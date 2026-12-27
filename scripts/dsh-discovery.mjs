/**
 * DeepSeek Harness installation & connector discovery.
 *
 * Locates the local DeepSeek Harness app and reads the *user's own* desktop
 * profile patch (~/.dsh/profiles/desktop/cordis.patch.yml) at runtime so the
 * ACP profile can load the same third-party LLM connectors (trae, workbuddy,
 * opencode-go, qwenwork, codearts, llm-pi-ai providers, ...).
 *
 * The generated ACP patch is written to the local data directory only; it is
 * never part of this repository and never uploaded anywhere.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dataDir } from './settings-store.mjs';

export function expandPath(input) {
  if (typeof input !== 'string') return '';
  let s = input.trim();
  if (!s) return '';
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) {
    s = path.join(os.homedir(), s.slice(1));
  }
  s = s.replace(/%([^%]+)%/g, (m, name) => process.env[name] ?? m);
  s = s.replace(/\$\{([^}]+)\}/g, (m, name) => process.env[name] ?? m);
  return s;
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

function exeCandidates() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    return unique([
      path.join(localAppData, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
      path.join(pf, 'DeepSeek Harness', 'DeepSeek Harness.exe'),
      path.join(pf86, 'DeepSeek Harness', 'DeepSeek Harness.exe'),
      path.join(home, 'AppData', 'Local', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    ]);
  }
  if (process.platform === 'darwin') {
    return unique([
      '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      path.join(home, 'Applications', 'DeepSeek Harness.app', 'Contents', 'MacOS', 'DeepSeek Harness'),
    ]);
  }
  return unique([
    '/opt/DeepSeek Harness/deepseek-harness',
    '/usr/local/bin/deepseek-harness',
    path.join(home, '.local', 'bin', 'deepseek-harness'),
  ]);
}

function normalizeConfiguredExe(raw) {
  let p = expandPath(raw);
  if (!p) return '';
  try {
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
      const names =
        process.platform === 'win32'
          ? ['DeepSeek Harness.exe', 'deepseek-harness.exe', 'deepseek-harness']
          : ['DeepSeek Harness', 'deepseek-harness', 'deepseek-harness.exe'];
      for (const n of names) {
        const c = path.join(p, n);
        if (fs.existsSync(c)) return c;
      }
    }
  } catch {}
  return p;
}

export function resolvePaths(settings) {
  const configuredExe = normalizeConfiguredExe(settings.harnessExe);
  const candidates = exeCandidates();
  const detectedExe = candidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  }) || '';
  const exe = configuredExe || detectedExe;

  let binPath = expandPath(settings.dshBin);
  const isAsarPath = (p) => /\.asar(?:[/\\]|$)/i.test(p);
  if (!binPath && exe) {
    binPath = path.join(
      path.dirname(exe),
      'resources',
      'app.asar',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh',
      'lib',
      'bin.js'
    );
  }

  const dshHome = process.env.DSH_HOME
    ? path.resolve(expandPath(process.env.DSH_HOME))
    : path.join(os.homedir(), '.dsh');
  const desktopProfileDir = path.join(dshHome, 'profiles', 'desktop');
  return {
    exe,
    configuredExe,
    detectedExe,
    exeExists: Boolean(exe) && fs.existsSync(exe),
    binPath,
    binExists: Boolean(binPath) && (isAsarPath(binPath) || fs.existsSync(binPath)),
    binIsAsar: isAsarPath(binPath),
    projectDir: expandPath(process.env.DSH_PROJECT_DIR) || process.cwd(),
    dshHome,
    desktopProfileDir,
    desktopPatchPath: path.join(desktopProfileDir, 'cordis.patch.yml'),
    desktopNodeModulesDir: path.join(desktopProfileDir, 'node_modules'),
    dshCacheDir: path.join(dshHome, 'cache'),
  };
}

// ---------------------------------------------------------------------------
// Minimal YAML block extraction (only what cordis.patch.yml needs)
// ---------------------------------------------------------------------------

/** Return raw top-level sequence blocks (each starting with "- " at column 0). */
function parseTopLevelBlocks(text) {
  const lines = text.split(/\r?\n/);
  const starts = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^-\s+/.test(lines[i])) starts.push(i);
  }
  const blocks = [];
  for (let k = 0; k < starts.length; k++) {
    const start = starts[k];
    const end = k + 1 < starts.length ? starts[k + 1] : lines.length;
    let blockLines = lines.slice(start, end);
    while (blockLines.length && blockLines[blockLines.length - 1].trim() === '') blockLines.pop();
    blocks.push({
      startLine: start + 1,
      text: blockLines.join('\n'),
      lines: blockLines,
    });
  }
  return blocks;
}

/** Parse a simple YAML scalar (quoted, or unquoted up to an inline comment). */
function parseScalar(raw) {
  if (raw === undefined || raw === null) return '';
  let s = String(raw).trim();
  if (!s) return '';
  if (s[0] === '"') {
    let out = '';
    for (let i = 1; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\\') {
        const n = s[++i];
        if (n === 'n') out += '\n';
        else if (n === 't') out += '\t';
        else if (n !== undefined) out += n;
      } else if (ch === '"') {
        return out;
      } else {
        out += ch;
      }
    }
    return out;
  }
  if (s[0] === "'") {
    let out = '';
    for (let i = 1; i < s.length; i++) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") {
          out += "'";
          i++;
        } else {
          return out;
        }
      } else {
        out += s[i];
      }
    }
    return out;
  }
  const hash = s.search(/\s+#/);
  if (hash >= 0) s = s.slice(0, hash);
  return s.trim();
}

function entryId(block) {
  const m = block.match(/^-\s+id:\s*(.*)$/m);
  return m ? parseScalar(m[1]) : '';
}

function entryModuleLine(block) {
  const m = block.match(/^  name:\s*(.*)$/m);
  if (!m) return null;
  return { rawValue: m[1], moduleName: parseScalar(m[1]) };
}

function entryDisabled(block) {
  const m = block.match(/^  disabled:\s*(.*)$/m);
  if (!m) return false;
  return /^(true|yes|on|1)$/i.test(parseScalar(m[1]));
}

function resolvePackageDir(nodeModulesDir, moduleName) {
  if (!moduleName) return '';
  if (moduleName.startsWith('file://')) {
    try {
      return path.dirname(fileURLToPath(moduleName));
    } catch {}
  }
  const parts = moduleName.split('/');
  const dir = path.join(nodeModulesDir, ...parts);
  try {
    if (fs.existsSync(dir)) return dir;
  } catch {}
  return '';
}

function readPackageJson(pkgDir) {
  try {
    const file = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function resolveExportTarget(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof value.default === 'string') return value.default;
    for (const v of Object.values(value)) {
      const found = resolveExportTarget(v);
      if (found) return found;
    }
  }
  return '';
}

function packageEntryPath(pkgDir, pkg) {
  const candidates = [];
  const exp = pkg?.exports;
  if (exp && typeof exp === 'object') {
    if (exp['./acp'] !== undefined) {
      const t = resolveExportTarget(exp['./acp']);
      if (t) candidates.push(t);
    }
    if (exp['.'] !== undefined) {
      const t = resolveExportTarget(exp['.']);
      if (t) candidates.push(t);
    }
  }
  if (typeof pkg?.main === 'string' && pkg.main) candidates.push(pkg.main);
  candidates.push('lib/index.mjs', 'lib/index.js', 'dist/host/index.js', 'index.mjs', 'index.js');
  for (const rel of candidates) {
    if (!rel) continue;
    const abs = path.resolve(pkgDir, rel);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
    } catch {}
  }
  return '';
}

function isProviderPackage(moduleName, id, pkg) {
  const keywords = Array.isArray(pkg?.keywords) ? pkg.keywords.map((k) => String(k).toLowerCase()) : [];
  if (keywords.includes('model-provider')) return true;
  if (keywords.includes('llm') && keywords.includes('dsh-plugin')) return true;
  const hay = `${moduleName} ${id}`.toLowerCase();
  return /(dsh-connect-(trae|workbuddy|qoder)|dsh-qwenwork-connect|dsh-codearts|dsh-opencode-go|dsh-provider-qoder)/.test(hay);
}

function isBuiltinProviderModule(id, moduleName) {
  if (!moduleName.startsWith('@deepseek-ai/')) return false;
  if (!moduleName.includes('/dsh-llm-')) return false;
  return /^llm-/.test(id);
}

function replaceModuleLine(block, newValueLiteral) {
  return block.replace(/^  name:.*$/m, `  name: ${newValueLiteral}`);
}

/**
 * Generate a local ACP overlay patch that mounts the third-party provider
 * plugins configured in the DeepSeek Harness desktop profile.
 */
export function generateConnectorPatch(settings, paths) {
  const result = {
    enabled: Boolean(settings.includeThirdPartyConnectors),
    desktopPatchPath: paths.desktopPatchPath,
    patchPath: '',
    connectors: [],
    skipped: [],
    warnings: [],
  };
  if (!settings.includeThirdPartyConnectors) {
    result.warnings.push('已关闭第三方连接器加载（仅使用 DeepSeek Harness 内置供应商）。');
    return result;
  }
  if (!fs.existsSync(paths.desktopPatchPath)) {
    result.warnings.push(
      `未找到 DeepSeek Harness 桌面端配置：${paths.desktopPatchPath}；将只使用内置供应商。`
    );
    return result;
  }

  let text;
  try {
    text = fs.readFileSync(paths.desktopPatchPath, 'utf8');
  } catch (err) {
    result.warnings.push(`读取桌面端配置失败：${err?.message ?? err}`);
    return result;
  }

  const blocks = parseTopLevelBlocks(text);
  const selected = [];

  for (const b of blocks) {
    const id = entryId(b.text);
    if (!id) continue;
    const modLine = entryModuleLine(b.text);
    if (!modLine || !modLine.moduleName) continue;
    const moduleName = modLine.moduleName;
    if (entryDisabled(b.text)) continue;

    // Built-in LLM provider plugin configured by user (e.g. llm-pi-ai).
    if (isBuiltinProviderModule(id, moduleName)) {
      selected.push({ id, moduleName, builtin: true, entryPath: '', block: b.text });
      continue;
    }

    // Third-party plugins live inside desktop/profile/node_modules.
    const pkgDir = resolvePackageDir(paths.desktopNodeModulesDir, moduleName);
    const pkg = pkgDir ? readPackageJson(pkgDir) : null;
    if (!pkg) {
      if (/^llm-|provider|connect|opencode/i.test(id)) {
        result.skipped.push({ id, moduleName, reason: '未在桌面端 node_modules 中找到该插件包' });
      }
      continue;
    }
    if (!isProviderPackage(moduleName, id, pkg)) continue;

    const entryPath = packageEntryPath(pkgDir, pkg);
    if (!entryPath) {
      result.skipped.push({ id, moduleName, reason: '无法解析插件入口文件' });
      continue;
    }
    const entryUrl = pathToFileURL(entryPath).href;
    const rewritten = replaceModuleLine(b.text, JSON.stringify(entryUrl));
    selected.push({
      id,
      moduleName: pkg.name || moduleName,
      version: pkg.version || '',
      builtin: false,
      entryPath,
      block: rewritten,
    });
  }

  if (selected.length === 0) {
    result.warnings.push('桌面端配置中未发现可加载的第三方模型供应商插件。');
    return result;
  }

  const yamlLines = ['- insert:'];
  for (const item of selected) {
    for (const line of item.block.split('\n')) {
      yamlLines.push('    ' + line);
    }
  }
  const runtimeDir = path.join(dataDir(), 'runtime');
  try {
    fs.mkdirSync(runtimeDir, { recursive: true });
    const patchPath = path.join(runtimeDir, 'connectors.patch.yml');
    fs.writeFileSync(patchPath, yamlLines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(patchPath, 0o600);
    } catch {}
    result.patchPath = patchPath;
    result.connectors = selected.map((s) => ({
      id: s.id,
      moduleName: s.moduleName,
      version: s.version || undefined,
      builtin: Boolean(s.builtin),
      entry: s.builtin ? s.moduleName : s.entryPath,
    }));
  } catch (err) {
    result.warnings.push(`写入第三方连接器 patch 失败：${err?.message ?? err}`);
  }
  return result;
}

export function cleanupPatchFile(patchPath) {
  if (!patchPath) return;
  try {
    fs.rmSync(patchPath, { force: true });
  } catch {}
}
