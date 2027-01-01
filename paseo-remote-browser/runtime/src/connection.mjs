import { EventEmitter } from 'node:events';
import { readFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chromeExecutable, chromeProfileDirectory, EGO_APPLICATION, egoExecutable, egoProfileDirectory } from './config.mjs';
import { RemoteBrowser } from './browser.mjs';
import { ChromeTools } from './chrome-tools.mjs';

export const BROWSER_MODES = ['existing', 'demo', 'dedicated', 'ego', 'ego-existing'];
/** Browsers this helper launches and owns: each launch's status and wording. */
const LAUNCHED = {
  dedicated: { status: 'opening_dedicated', opening: '正在打开 AI 专用浏览器', closed: 'AI 专用浏览器已关闭', connected: 'AI 专用浏览器已连接，登录状态会保留到下次' },
  demo: { status: 'opening_demo', opening: '正在打开独立演示浏览器', closed: '独立演示浏览器已关闭', connected: '独立演示浏览器已连接' },
  ego: { status: 'opening_ego', opening: '正在打开店铺 Ego', closed: '店铺 Ego 已关闭', connected: '店铺 Ego 已连接，登录状态会保留到下次' },
};
/** Browsers the person runs, attached with their consent: each one's wording. */
const ATTACHED = {
  existing: { name: 'Chrome', connected: '已接入原有 Chrome，沿用源端登录状态' },
  'ego-existing': { name: 'Ego', connected: '已接入正在运行的 Ego，沿用其中的登录状态' },
};
/** A sign-in identity of a browser this helper launches: one data directory per name. */
export const DEFAULT_PROFILE = '默认';
export function profileName(value) {
  const name = String(value ?? DEFAULT_PROFILE).trim() || DEFAULT_PROFILE;
  if (!/^[\p{L}\p{N} ._@-]{1,64}$/u.test(name) || name.startsWith('.')) throw new Error('身份名只能用文字、数字、空格、点、@、横线和下划线，最长 64 个字');
  return name;
}

export function parseDebuggingEndpoint(contents) {
  const lines = String(contents).trim().split(/\r?\n/);
  if (lines.length !== 2 || !/^\d+$/.test(lines[0])
    || !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(lines[1])) {
    const error = new Error('Chrome 接入信息无效，请在源电脑重新开启远程调试');
    error.code = 'browser_setup_required'; throw error;
  }
  const port = Number(lines[0]);
  if (port < 1 || port > 65535) {
    const error = new Error('Chrome 接入信息无效，请在源电脑重新开启远程调试');
    error.code = 'browser_setup_required'; throw error;
  }
  return { browserUrl: 'http://127.0.0.1:' + port, webSocketUrl: 'ws://127.0.0.1:' + port + lines[1] };
}

export async function existingChromeEndpoint(profileDirectory) {
  try { return parseDebuggingEndpoint(await readFile(join(profileDirectory, 'DevToolsActivePort'), 'utf8')); }
  catch (cause) {
    if (cause.code === 'browser_setup_required') throw cause;
    const error = new Error('请在源电脑已登录的 Chrome 中打开 chrome://inspect/#remote-debugging，并开启远程调试');
    error.code = 'browser_setup_required'; throw error;
  }
}

export class BrowserConnection extends EventEmitter {
  constructor(options) {
    super();
    this.home = options.home;
    this.browserFactory = options.browserFactory || (() => new RemoteBrowser(this.home));
    this.toolsFactory = options.toolsFactory || (() => new ChromeTools(this.home));
    this.spawn = options.spawn || spawn;
    this.resolveEndpoint = options.resolveEndpoint || existingChromeEndpoint;
    this.profileDirectory = options.profileDirectory || chromeProfileDirectory;
    this.chromePath = options.chromePath || chromeExecutable();
    // One persistent profile per Host: sign in once, later AI launches keep those logins.
    this.dedicatedProfile = options.dedicatedProfile || join(this.home, 'dedicated-profile');
    // Further Chrome identities, and Ego's (one per store or person), beside the default AI profile.
    this.chromeProfiles = options.chromeProfiles || join(this.home, 'chrome-profiles');
    this.egoProfiles = options.egoProfiles || join(this.home, 'ego-profiles');
    this.egoPath = options.egoPath || (() => egoExecutable());
    this.egoProfileDirectory = options.egoProfileDirectory || (() => egoProfileDirectory());
    this.openEgoSettings = options.openEgoSettings || (() => this.spawn('open', ['-a', EGO_APPLICATION, 'chrome://inspect/#remote-debugging'], { stdio: 'ignore' }).on('error', () => {}));
    this.status = 'idle'; this.id = null; this.browser = null; this.tools = null;
    this.child = null; this.mode = null; this.message = '选择接入已有 Chrome，或打开独立演示浏览器';
    this.pending = null;
  }
  state() {
    return { id: this.id, status: this.status, mode: this.mode, profile: this.profile || null, channel: this.channel || 'stable',
      message: this.message, ownsBrowser: this.mode in LAUNCHED, setupUrl: 'chrome://inspect/#remote-debugging',
      preservesLogin: this.mode !== 'demo' };
  }
  update(status, message) { this.status = status; this.message = message; this.emit('state', this.state()); }
  assert(id) {
    if (!id || id !== this.id) throw new Error('浏览器连接已改变，请重新选择标签并读取页面');
  }
  connect(input, onReady = async () => {}) {
    if (this.id || this.pending || this.status === 'disconnecting') return Promise.reject(new Error('已有浏览器连接，请先断开再重新接入'));
    if (!BROWSER_MODES.includes(input.mode)) return Promise.reject(new Error('请选择浏览器接入方式'));
    if (input.channel && !['stable', 'beta', 'dev', 'canary'].includes(input.channel))
      return Promise.reject(new Error('不支持这个 Chrome 通道'));
    let profile = null;
    try { if (input.mode === 'ego' || input.mode === 'dedicated') profile = profileName(input.profile); } catch (error) { return Promise.reject(error); }
    const id = randomUUID();
    this.id = id; this.mode = input.mode; this.profile = profile; this.channel = input.channel || 'stable';
    this.browser = this.browserFactory(); this.tools = this.toolsFactory(); this.child = null;
    this.emit('resources', { id, browser: this.browser, tools: this.tools });
    const pending = this.connectNow(id, input, onReady);
    this.pending = pending;
    pending.finally(() => { if (this.pending === pending) this.pending = null; }).catch(() => {});
    return pending;
  }
  async connectNow(id, input, onReady) {
    const browser = this.browser, tools = this.tools;
    try {
      let endpoint;
      const attached = ATTACHED[input.mode];
      if (attached) {
        this.update('checking_browser', `正在检查源电脑已有的 ${attached.name}`);
        const ego = input.mode === 'ego-existing';
        try { endpoint = await this.resolveEndpoint(ego ? this.egoProfileDirectory() : this.profileDirectory(this.channel)); }
        catch (error) {
          if (!ego || error.code !== 'browser_setup_required') throw error;
          // Bring its setting page up, so whoever is at the Host only ticks the box.
          this.openEgoSettings();
          throw Object.assign(new Error('Ego 还没有开启远程调试：已在 Ego 中打开设置页，请勾选「Allow remote debugging for this browser instance」后重试'), { code: 'browser_setup_required' });
        }
        this.assert(id);
        this.update('awaiting_permission', `请在源电脑 ${attached.name} 的连接提示中选择允许（Allow）`);
      } else {
        const launch = LAUNCHED[input.mode], reused = input.mode !== 'demo';
        this.update(launch.status, launch.opening);
        // Chrome's default identity keeps the AI profile's original directory and its sign-ins.
        const directory = input.mode === 'dedicated' ? (this.profile === DEFAULT_PROFILE ? this.dedicatedProfile : join(this.chromeProfiles, this.profile))
          : input.mode === 'ego' ? join(this.egoProfiles, this.profile) : join(this.home, 'demo-profiles', id);
        await mkdir(directory, { recursive: true });
        // A reused profile keeps the previous launch's port file; wait for this launch's.
        if (reused) await rm(join(directory, 'DevToolsActivePort'), { force: true });
        this.assert(id);
        const executable = input.mode === 'ego' ? this.egoPath() : this.chromePath;
        this.child = this.spawn(executable, ['--user-data-dir=' + directory, '--remote-debugging-port=0',
          '--no-first-run', '--no-default-browser-check', '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
          '--window-size=1180,920', '--new-window', input.sourceUrl], { stdio: 'ignore' });
        this.child.on('error', () => {
          if (this.id === id) this.update('failed', input.mode === 'ego' ? '无法启动 Ego，请检查是否已安装 Ego Lite' : '无法启动 Chrome，请检查是否已安装浏览器');
        });
        this.child.on('exit', () => {
          if (this.id === id && this.status === 'connected') this.update('disconnected', launch.closed);
        });
        for (let attempt = 0; attempt < 60; attempt++) {
          this.assert(id);
          try { endpoint = await this.resolveEndpoint(directory); break; }
          catch (error) {
            if (attempt === 59 || this.status === 'failed') throw error;
            await new Promise(resolve => setTimeout(resolve, 200));
          }
        }
      }
      this.assert(id);
      await browser.connect({ endpoint, authorizationTimeout: attached ? 180000 : 15000 });
      this.assert(id);
      this.update('preparing_tools', attached
        ? `观看连接已建立；${attached.name} 会再显示一次 AI 工具连接提示，请选择允许（Allow）`
        : '正在准备 AI 浏览器工具');
      await tools.start(endpoint);
      this.assert(id);
      const authorized = await tools.authorize();
      if (authorized?.isError) throw new Error('Chrome AI 连接未获授权');
      this.assert(id);
      await onReady({ id, browser, tools, mode: this.mode });
      this.assert(id);
      this.update('connected', (attached || LAUNCHED[input.mode]).connected);
      return this.state();
    } catch (error) {
      this.emit('diagnostic', { phase: this.status, code: error.code || 'connection_failed', command: error.method || undefined });
      if (this.id === id) {
        tools.close();
        this.child?.kill('SIGTERM'); this.child = null;
        await browser.close();
        if (this.id === id) this.update(error.code === 'browser_setup_required' ? 'needs_setup' : 'failed',
          error.code === 'browser_setup_required' ? error.message : '浏览器未授权或连接失败，请检查源电脑上的 Chrome 提示');
      }
      throw error;
    }
  }
  disconnect() {
    if (this.disconnecting) return this.disconnecting;
    const browser = this.browser, tools = this.tools, child = this.child;
    this.id = null; this.pending = null; this.child = null;
    this.update('disconnecting', '正在断开浏览器连接');
    tools?.close(); child?.kill('SIGTERM');
    const closing = (async () => {
      await browser?.close();
      this.browser = null; this.tools = null; this.mode = null;
      this.update('idle', '已断开；已有浏览器及其登录状态继续保留');
    })();
    this.disconnecting = closing;
    void closing.finally(() => { if (this.disconnecting === closing) this.disconnecting = null; }).catch(() => {});
    return closing;
  }
}
