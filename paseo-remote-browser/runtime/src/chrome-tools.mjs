import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { projectRoot } from './config.mjs';
import { artifactsDirectory } from './artifacts.mjs';

export class ChromeTools {
  constructor(root) {
    this.root = root;
    this.nextId = 1;
    this.pending = new Map();
    this.identities = new Map();
    this.tools = [];
    this.process = null;
  }
  /**
   * Attaches by the browser's WebSocket address: a browser whose debugging was switched on in its
   * settings page (chrome://inspect, also Ego and other Chromium browsers) serves no /json discovery.
   */
  async start(endpoint) {
    const entry = join(projectRoot, process.env.REMOTE_BROWSER_BUNDLE_ROOT ? '' : 'src', 'chrome-tools-entry.mjs');
    const outputs = artifactsDirectory(this.root);
    await mkdir(outputs, { recursive: true, mode: 0o700 });
    await mkdir(join(this.root, 'uploads'), { recursive: true, mode: 0o700 });
    this.process = spawn(process.execPath, [entry, '--ws-endpoint=' + endpoint.webSocketUrl,
      '--experimental-structured-content', '--no-usage-statistics', '--no-performance-crux', '--redact-network-headers',
      '--filesystem-root=' + outputs, '--filesystem-root=' + join(this.root, 'uploads')], {
      cwd: outputs,
      env: { ...process.env, CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1',
        CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1' },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    this.process.on('message', message => {
      if (message?.type !== 'page-targets') return;
      const pending = this.identities.get(message.id); if (!pending) return;
      this.identities.delete(message.id); clearTimeout(pending.timer); pending.resolve(new Map(message.pages));
    });
    this.process.stderr.on('data', chunk => {
      this.lastDiagnostic = String(chunk).slice(-2000);
    });
    this.process.on('error', error => this.rejectPending(error));
    this.process.on('exit', () => this.rejectPending(new Error('Chrome AI 工具已退出')));
    createInterface({ input: this.process.stdout }).on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!message.id || !this.pending.has(message.id)) return;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id); clearTimeout(pending.timer);
      message.error ? pending.reject(new Error(message.error.message)) : pending.resolve(message.result);
    });
    const initialized = await this.request('initialize', {
      protocolVersion: '2025-03-26', capabilities: {},
      clientInfo: { name: 'remote-browser', version: '0.1.0' },
    });
    this.process.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    this.tools = (await this.request('tools/list', {})).tools;
    return { server: initialized.serverInfo, count: this.tools.length };
  }
  request(method, params, timeout = 45000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Chrome AI 工具调用超时')); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.process.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async call(name, args = {}) {
    if (!this.tools.some(tool => tool.name === name)) throw new Error('当前浏览器工具不支持：' + name);
    return this.request('tools/call', { name, arguments: args }, 90000);
  }
  authorize() {
    return this.request('tools/call', { name: 'list_pages', arguments: {} }, 180000);
  }
  pageTargets(pages) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.identities.delete(id); reject(new Error('标签身份读取超时')); }, 5000);
      this.identities.set(id, { resolve, reject, timer });
      if (!this.process?.connected) { clearTimeout(timer); this.identities.delete(id); reject(new Error('浏览器工具已断开')); return; }
      this.process.send({ type: 'page-targets', id, pages }, error => { if (error) this.rejectPending(new Error('浏览器工具已断开')); });
    });
  }
  rejectPending(error) {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    for (const pending of this.identities.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.identities.clear();
  }
  close() { this.rejectPending(new Error('Chrome AI 连接已取消')); this.process?.kill('SIGTERM'); }
}
