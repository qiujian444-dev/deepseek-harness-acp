/**
 * DeepSeek Harness ACP client for ZCode plugin `deepseek-harness-acp`.
 *
 * Spawns `DeepSeek Harness.exe` in Electron-as-node mode running the bundled
 * dsh CLI with `--profile acp` (Agent Client Protocol over JSON-RPC stdio),
 * and exposes request/notification helpers on top of the newline-delimited
 * JSON stream.
 *
 * Verified protocol surface (from dsh-acp 0.4.0-rc.1):
 *   initialize { protocolVersion: 1, clientCapabilities: {} }
 *   session/new { cwd, mcpServers: [] } -> { sessionId, configOptions }
 *   session/list { cursor? } -> { sessions: [{ sessionId, cwd }], nextCursor? }
 *   session/resume { sessionId, cwd, mcpServers: [] } -> { configOptions }
 *   session/prompt { sessionId, prompt: [{ type: 'text', text }] } -> { stopReason }
 *   session/set_config_option { sessionId, configId, value } -> { configOptions }
 *   session/close { sessionId } -> {}
 *   notification: session/cancel { sessionId }
 *   server -> client requests: session/request_permission
 *   server -> client notifications: session/update
 */

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';

export class AcpClient {
  /**
   * @param {object} cfg
   * @param {string} cfg.exe       DeepSeek Harness.exe path
   * @param {string} cfg.binPath   dsh CLI entry (lib/bin.js inside app.asar)
   * @param {string} cfg.projectDir default workspace directory
   * @param {string[]} [cfg.patches] optional --patch overlay paths (repeatable)
   * @param {boolean} [cfg.autoApprove]
   * @param {string} [cfg.permissionMode]
   */
  constructor(cfg) {
    this.cfg = cfg;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.collectors = new Map(); // sessionId -> collector (during session/prompt)
    this.activeSessions = new Set();
    this.ready = null;
    this.stderrTail = '';
    this.stderrLines = [];
    this.lastExit = null;
  }

  /** Start the ACP server once and complete the initialize handshake. */
  async ensureStarted() {
    if (this.ready) return this.ready;
    this.ready = this._start();
    try {
      return await this.ready;
    } catch (err) {
      this.ready = null;
      throw err;
    }
  }

  async _start() {
    const { exe, binPath, projectDir } = this.cfg;
    const patches = Array.isArray(this.cfg.patches)
      ? this.cfg.patches.filter(Boolean)
      : this.cfg.extraPatch
        ? [this.cfg.extraPatch]
        : [];
    if (!exe) {
      throw new Error(
        '未找到 DeepSeek Harness 可执行文件。\n' +
          '请安装 DeepSeek Harness，或在插件设置面板中填写 Harness 可执行文件路径（也可通过环境变量 DSH_HARNESS_EXE 指定）。'
      );
    }
    if (!fs.existsSync(exe)) {
      throw new Error(
        `DeepSeek Harness 可执行文件不存在：${exe}\n` +
          '请在插件设置面板中检查 Harness 可执行文件路径。'
      );
    }
    if (!binPath) {
      throw new Error(
        'dsh CLI 入口未配置：dsh_bin 为空。请填写 <安装目录>\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js。'
      );
    }
    // binPath 通常位于 app.asar 内部，普通 Node 的 fs.existsSync 看不到虚拟路径；
    // 只对非 asar 路径做存在性检查，asar 路径交给 Electron 进程解析。
    if (!binPath.includes('.asar') && !fs.existsSync(binPath)) {
      throw new Error(
        `dsh CLI 入口不存在：${binPath}\n` +
          '请在插件设置中填写 dsh_bin（通常为 <安装目录>\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js）。'
      );
    }

    const args = [binPath, '--profile', 'acp'];
    for (const patch of patches) args.push('--patch', patch);

    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    if (this.cfg.permissionMode) env.DSH_PERMISSION_MODE = this.cfg.permissionMode;
    const proc = spawn(exe, args, {
      cwd: projectDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    this.stderrTail = '';
    this.stderrLines = [];
    this.lastExit = null;

    const rl = createInterface({ input: proc.stdout });
    rl.on('line', (line) => this._onLine(line));

    proc.stderr.on('data', (buf) => {
      const s = buf.toString();
      this.stderrTail = (this.stderrTail + s).slice(-16000);
      const newLines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (newLines.length) {
        this.stderrLines.push(...newLines);
        if (this.stderrLines.length > 200) this.stderrLines = this.stderrLines.slice(-200);
      }
      process.stderr.write('[dsh-acp] ' + s);
    });
    proc.on('error', (err) => this._onExit(null, null, err));
    proc.on('exit', (code, signal) => this._onExit(code, signal, null));

    return this.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, 120000);
  }

  /** Return warning lines emitted by dsh on stderr during startup. */
  getStderrWarnings() {
    const out = [];
    for (const line of this.stderrLines) {
      if (/dsh:\s*(warning|disabling)/i.test(line) || /incompatible|did not activate|pending \(waiting for service/i.test(line)) {
        const cleaned = line.replace(/^dsh:\s*/i, '').trim();
        if (cleaned) out.push(cleaned);
      }
    }
    return [...new Set(out)].slice(-20);
  }

  _onExit(code, signal, err) {
    if (this.proc === null && !this.ready) {
      // already torn down
    }
    const info = err
      ? `ACP 进程启动失败：${err.message}`
      : `ACP 进程退出（code=${code}, signal=${signal ?? ''}）`;
    const tail = this.stderrTail.trim().split('\n').slice(-4).join(' | ');
    this.lastExit = tail ? `${info}: ${tail}` : info;
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error(this.lastExit));
    }
    this.pending.clear();
    this.collectors.clear();
    this.activeSessions.clear();
    this.proc = null;
    this.ready = null;
    if (!err) process.stderr.write(`[dsh-acp] ${info}\n`);
  }

  _onLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stderr.write('[dsh-acp] non-JSON stdout line: ' + line.slice(0, 200) + '\n');
      return;
    }

    // Response to one of our requests
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        const detail = msg.error.message ?? JSON.stringify(msg.error);
        p.reject(new Error(`ACP ${p.method} 失败：${detail}`));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    // Server -> client request
    if (msg.method !== undefined && msg.id !== undefined) {
      this._onServerRequest(msg);
      return;
    }

    // Server -> client notification
    if (msg.method !== undefined) {
      this._onNotification(msg);
    }
  }

  _onServerRequest(msg) {
    if (msg.method === 'session/request_permission') {
      const params = msg.params || {};
      const options = Array.isArray(params.options) ? params.options : [];
      const allow = this.cfg.autoApprove !== false;
      const wantKinds = allow ? ['allow_once', 'allow_once_like'] : ['reject_once'];
      const wantIds = allow ? ['allow-once'] : ['reject-once'];
      const chosen =
        options.find((o) => wantKinds.includes(o.kind)) ||
        options.find((o) => wantIds.includes(o.optionId)) ||
        null;
      process.stderr.write(
        `[dsh-acp] permission request (${msg.method}) mode=${allow ? 'allow' : 'reject'} -> ${chosen ? chosen.optionId : 'cancelled'}\n`
      );
      this.send({
        jsonrpc: '2.0',
        id: msg.id,
        result: chosen
          ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
          : { outcome: { outcome: 'cancelled' } },
      });
      return;
    }
    this.send({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not supported by ACP bridge: ${msg.method}` },
    });
  }

  _onNotification(msg) {
    if (msg.method !== 'session/update') return;
    const params = msg.params || {};
    const { sessionId, update } = params;
    if (!sessionId || !update) return;
    const collector = this.collectors.get(sessionId);
    if (collector) collector.onUpdate(update);
  }

  send(obj) {
    if (!this.proc || !this.proc.stdin.writable) throw new Error('ACP 进程未运行');
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  request(method, params, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const proc = this.proc;
      if (!proc || !proc.stdin.writable) {
        reject(new Error('ACP 进程未运行'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`ACP ${method} 超时（${timeoutMs} ms）`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  /** Shut the child process down (used when the MCP server exits). */
  close() {
    if (this.proc) {
      try {
        this.proc.stdin.end();
      } catch {}
      try {
        this.proc.kill();
      } catch {}
      this.proc = null;
    }
    this.ready = null;
  }
}
