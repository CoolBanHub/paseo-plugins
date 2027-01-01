import { EventEmitter } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export class RemoteBrowser extends EventEmitter {
  constructor(root) {
    super();
    this.root = root; this.pending = new Map(); this.tabs = new Map(); this.sessions = new Map();
    this.selected = null; this.generation = 0; this.nextId = 1; this.sequence = 0;
    this.downloads = new Map(); this.lastFrame = null; this.disposed = false;
    this.switchQueue = Promise.resolve(); this.ready = false;
  }
  async connect({ endpoint, authorizationTimeout = 15000 } = {}) {
    if (!endpoint) throw new Error('请选择明确的浏览器连接');
    this.browserUrl = endpoint.browserUrl;
    this.socket = new WebSocket(endpoint.webSocketUrl);
    this.socket.addEventListener('message', event => this.onMessage(JSON.parse(String(event.data))));
    this.socket.addEventListener('close', () => {
      this.ready = false;
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('浏览器连接已断开')); }
      this.pending.clear(); this.emit('status', { status: 'disconnected' });
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.socket.close(); reject(new Error('浏览器连接授权超时')); }, authorizationTimeout);
      const done = fn => value => { clearTimeout(timer); fn(value); };
      this.socket.addEventListener('open', done(resolve), { once: true });
      this.socket.addEventListener('error', done(() => reject(new Error('浏览器连接失败'))), { once: true });
      this.socket.addEventListener('close', done(() => reject(new Error('浏览器连接已取消'))), { once: true });
    });
    await this.call('Browser.getVersion', {}, undefined, authorizationTimeout);
    this.authorized = true; this.emit('status', { status: 'initializing' });
    await mkdir(join(this.root, 'downloads'), { recursive: true });
    await this.call('Browser.setDownloadBehavior', {
      behavior: 'allowAndName', downloadPath: join(this.root, 'downloads'), eventsEnabled: true,
    });
    await this.call('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await this.call('Target.getTargets');
    await Promise.allSettled(targetInfos.filter(target => target.type === 'page').map(target => this.add(target)));
    this.ready = true;
    this.emit('status', { status: 'connected' });
  }
  call(method, params = {}, sessionId, timeout = 15000) {
    if (this.socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('浏览器尚未连接'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Object.assign(new Error('浏览器操作超时：' + method), { code: 'cdp_timeout', method })); }, timeout);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  async pageCall(targetId, method, params = {}) {
    const tab = this.tabs.get(targetId);
    if (!tab) throw new Error('这个标签页已关闭');
    await tab.attaching;
    return this.call(method, params, tab.sessionId);
  }
  async add(target) {
    if (this.disposed) return;
    if (!/^(https?:\/\/|about:blank$)/.test(target.url)) {
      const previous = this.tabs.get(target.targetId);
      if (previous) {
        this.tabs.delete(target.targetId); this.sessions.delete(previous.sessionId);
        if (this.selected === target.targetId) {
          this.selected = null; this.lastFrame = null; this.generation++;
          this.emit('selection', this.selection());
        }
        void this.call('Target.detachFromTarget', { sessionId: previous.sessionId }).catch(() => {});
        this.publish();
      }
      return;
    }
    const existing = this.tabs.get(target.targetId);
    if (existing) { Object.assign(existing, { title: target.title, url: target.url }); this.publish(); return existing.attaching; }
    const tab = { targetId: target.targetId, title: target.title, url: target.url, openerId: target.openerId,
      dialog: null, chooser: null, sessionId: null, canBack: false, canForward: false };
    this.tabs.set(target.targetId, tab);
    tab.attaching = (async () => {
      const { sessionId } = await this.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      tab.sessionId = sessionId; this.sessions.set(sessionId, target.targetId);
      await this.call('Page.enable', {}, sessionId);

    })();
    tab.attaching.catch(error => { tab.unavailable = true; this.publish(); this.emit('page-error', { code: error.code || 'page_failed', command: error.method }); });
    tab.attaching.then(() => {
      if (target.openerId && target.openerId === this.selected)
        void this.select(target.targetId).catch(error => this.emit('notice', error.message));
    }).catch(() => {});
    this.publish(); return tab.attaching;
  }
  onMessage(message) {
    if (message.id) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id); clearTimeout(pending.timer);
      message.error ? pending.reject(Object.assign(new Error(message.error.message), { code: 'cdp_error', method: pending.method })) : pending.resolve(message.result);
      return;
    }
    const { method, params, sessionId } = message;
    const targetId = this.sessions.get(sessionId);
    const tab = this.tabs.get(targetId);
    if (['Target.targetCreated', 'Target.targetInfoChanged'].includes(method) && params.targetInfo.type === 'page')
      void this.add(params.targetInfo).catch(() => {});
    if (method === 'Target.targetDestroyed') {
      const removed = this.tabs.get(params.targetId);
      if (removed) this.sessions.delete(removed.sessionId);
      this.tabs.delete(params.targetId); this.publish();
      if (this.selected === params.targetId) {
        this.selected = null; this.generation++; this.lastFrame = null;
        this.emit('selection', this.selection()); this.publish();
        const next = this.tabs.keys().next().value;
        if (next) void this.select(next).catch(error => this.emit('notice', error.message));
        else this.emit('status', { status: 'empty' });
      }
    }
    if (method === 'Page.screencastFrame') {
      void this.call('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => {});
      if (targetId !== this.selected) return;
      this.lastFrame = { sequence: ++this.sequence, targetId, generation: this.generation,
        data: params.data, width: params.metadata.deviceWidth, height: params.metadata.deviceHeight, at: Date.now() };
      this.emit('frame', this.lastFrame);
    }
    if (method === 'Page.frameNavigated' && !params.frame.parentId && tab) {
      tab.url = params.frame.url;
      if (targetId === this.selected) { this.generation++; this.lastFrame = null; this.emit('selection', this.selection()); }
      void this.history(targetId);
      if (params.type === 'BackForwardCacheRestore') {
        void this.metadata(targetId);
        if (targetId === this.selected) void this.refreshStream(targetId).catch(error => this.emit('notice', error.message));
      }
      this.publish();
    }
    if (method === 'Page.loadEventFired' && tab) {
      void this.metadata(targetId); void this.history(targetId);
      if (targetId === this.selected) void this.refreshStream(targetId).catch(error => this.emit('notice', error.message));
    }
    if (method === 'Page.navigatedWithinDocument' && tab) {
      tab.url = params.url;
      void this.metadata(targetId); void this.history(targetId);
      if (targetId === this.selected) void this.refreshStream().catch(error => this.emit('notice', error.message));
    }
    if (method === 'Page.javascriptDialogOpening' && tab) {
      tab.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt };
      this.publish();
    }
    if (method === 'Page.javascriptDialogClosed' && tab) { tab.dialog = null; this.publish(); }
    if (method === 'Page.fileChooserOpened' && tab) {
      tab.chooser = { backendNodeId: params.backendNodeId, multiple: params.mode === 'selectMultiple' }; this.publish();
    }
    if (method === 'Browser.downloadWillBegin') {
      this.downloads.set(params.guid, { id: params.guid, name: params.suggestedFilename, state: 'inProgress', bytes: 0 });
      this.emit('downloads', [...this.downloads.values()]);
    }
    if (method === 'Browser.downloadProgress') {
      const download = this.downloads.get(params.guid);
      if (download) Object.assign(download, { state: params.state, bytes: params.receivedBytes });
      this.emit('downloads', [...this.downloads.values()]);
    }
  }
  selection() { return { targetId: this.selected, generation: this.generation }; }
  list() {
    return [...this.tabs.values()].map(({ targetId, title, url, openerId, dialog, chooser, canBack, canForward, unavailable }) =>
      ({ targetId, title: title || (url === 'about:blank' ? '新标签页' : url), url, openerId,
        active: targetId === this.selected, dialog, fileChooser: chooser ? { multiple: chooser.multiple } : null,
        canBack, canForward, unavailable: unavailable === true }));
  }
  publish() { this.emit('tabs', { tabs: this.list(), ...this.selection() }); }
  select(targetId) {
    const pending = this.switchQueue.then(() => this.selectNow(targetId));
    this.switchQueue = pending.catch(() => {}); return pending;
  }
  async selectNow(targetId) {
    if (!this.tabs.has(targetId)) throw new Error('这个标签页已关闭');
    if (this.tabs.get(targetId).unavailable) throw new Error('这个页面暂时无法读取，请在源电脑检查后重新连接');
    if (this.selected === targetId && this.lastFrame) return this.selection();
    const previous = this.selected;
    this.selected = targetId; this.generation++; this.lastFrame = null;
    this.emit('selection', this.selection()); this.publish();
    if (previous && this.tabs.has(previous)) {
      await this.pageCall(previous, 'Page.stopScreencast').catch(() => {});
      await this.pageCall(previous, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
      await this.pageCall(previous, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
    }
    await this.pageCall(targetId, 'Page.setInterceptFileChooserDialog', { enabled: true });
    await this.pageCall(targetId, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    await this.call('Target.activateTarget', { targetId });
    await this.pageCall(targetId, 'Page.startScreencast', {
      format: 'jpeg', quality: 65, maxWidth: 1280, maxHeight: 1000, everyNthFrame: 1,
    });
    await this.history(targetId);
    void this.seedFrame(targetId).catch(() => {});
    return this.selection();
  }
  async seedFrame(targetId) {
    const generation = this.generation;
    if (this.lastFrame || this.tabs.get(targetId)?.dialog) return;
    const metrics = await this.pageCall(targetId, 'Page.getLayoutMetrics');
    const viewport = metrics.cssVisualViewport || metrics.visualViewport;
    const picture = await this.pageCall(targetId, 'Page.captureScreenshot', { format: 'jpeg', quality: 65, captureBeyondViewport: false });
    if (this.disposed || this.selected !== targetId || this.generation !== generation || this.lastFrame) return;
    this.lastFrame = { sequence: ++this.sequence, targetId, generation, data: picture.data,
      width: viewport.clientWidth, height: viewport.clientHeight, at: Date.now() };
    this.emit('frame', this.lastFrame);
  }
  async history(targetId = this.selected) {
    if (!targetId || !this.tabs.has(targetId)) return;
    try {
      const history = await this.pageCall(targetId, 'Page.getNavigationHistory');
      const tab = this.tabs.get(targetId);
      if (!tab) return;
      tab.canBack = history.currentIndex > 0; tab.canForward = history.currentIndex + 1 < history.entries.length;
      this.publish(); return history;
    } catch {}
  }
  async metadata(targetId) {
    const tab = this.tabs.get(targetId);
    if (!tab || tab.dialog) return;
    try {
      const value = await this.evaluate(targetId, '({title:document.title,url:location.href})');
      if (this.tabs.get(targetId) === tab) { tab.title = value.title; tab.url = value.url; this.publish(); }
    } catch {}
  }
  refreshStream(targetId = this.selected) {
    const pending = this.switchQueue.then(() => this.refreshStreamNow(targetId));
    this.switchQueue = pending.catch(() => {}); return pending;
  }
  async refreshStreamNow(targetId) {
    if (this.selected !== targetId) return;
    if (!targetId || !this.tabs.has(targetId)) return;
    await this.pageCall(targetId, 'Page.stopScreencast');
    this.lastFrame = null; this.generation++; this.emit('selection', this.selection()); this.publish();
    await this.pageCall(targetId, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    await this.pageCall(targetId, 'Page.startScreencast', {
      format: 'jpeg', quality: 65, maxWidth: 1280, maxHeight: 1000, everyNthFrame: 1,
    });
    void this.seedFrame(targetId).catch(() => {});
  }
  checkInput(action) {
    if (!this.lastFrame || action.targetId !== this.selected || action.generation !== this.generation)
      throw new Error('标签或页面已切换，请等待新画面再操作');
    if (action.x !== undefined && (!Number.isFinite(action.x) || !Number.isFinite(action.y)
      || action.x < 0 || action.y < 0 || action.x > this.lastFrame.width || action.y > this.lastFrame.height))
      throw new Error('画面坐标已失效');
  }
  async action(action) {
    const targetId = action.targetId || this.selected;
    if (action.type === 'select') return this.select(action.targetId);
    if (action.type === 'new') {
      const { targetId: created } = await this.call('Target.createTarget', { url: normalizeUrl(action.url || 'about:blank') });
      const { targetInfos } = await this.call('Target.getTargets');
      const target = targetInfos.find(item => item.targetId === created);
      if (target) await this.add(target);
      await this.select(created); return { targetId: created };
    }
    if (action.type === 'close') {
      if (!this.tabs.has(targetId)) throw new Error('标签页已关闭');
      if (this.tabs.size === 1) throw new Error('请至少保留一个标签页');
      return this.call('Target.closeTarget', { targetId });
    }
    if (action.type === 'navigate') return this.pageCall(targetId, 'Page.navigate', { url: normalizeUrl(action.url) });
    if (action.type === 'reload') return this.pageCall(targetId, 'Page.reload');
    if (action.type === 'back' || action.type === 'forward') {
      const history = await this.history(targetId);
      const entry = history?.entries[history.currentIndex + (action.type === 'back' ? -1 : 1)];
      if (!entry) throw new Error('没有可前进或后退的页面');
      return this.pageCall(targetId, 'Page.navigateToHistoryEntry', { entryId: entry.id });
    }
    if (action.type === 'source') return this.pageCall(targetId, 'Page.bringToFront');
    if (action.type === 'viewport') {
      // The page lays out at the viewer's size, as a local browser tab does; the screencast follows.
      const width = Math.round(action.width), height = Math.round(action.height);
      if (!(width >= 200 && width <= 4096 && height >= 150 && height <= 4096)) throw new Error('页面尺寸无效');
      await this.pageCall(targetId, 'Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
      // A still page sends no screencast frame after it lays out again; capture one at the new size.
      if (targetId === this.selected) { this.lastFrame = null; void this.seedFrame(targetId).catch(() => {}); }
      return { ok: true };
    }
    if (action.type === 'stream') {
      return this.refreshStream(targetId);
    }
    if (action.type === 'dialog') {
      const tab = this.tabs.get(targetId);
      if (!tab?.dialog) throw new Error('这个弹窗已关闭');
      return this.pageCall(targetId, 'Page.handleJavaScriptDialog', { accept: action.accept === true, promptText: String(action.text || '') });
    }
    if (action.type === 'files') {
      const tab = this.tabs.get(targetId);
      if (!tab?.chooser) throw new Error('请先在远端页面选择上传文件');
      const files = action.paths;
      await this.pageCall(targetId, 'DOM.setFileInputFiles', { files, backendNodeId: tab.chooser.backendNodeId });
      tab.chooser = null; this.publish(); return { ok: true };
    }
    this.checkInput(action);
    if (action.type === 'mouse') {
      if (!['mousePressed', 'mouseReleased', 'mouseMoved'].includes(action.event)) throw new Error('鼠标操作不支持');
      return this.pageCall(targetId, 'Input.dispatchMouseEvent', {
        type: action.event, x: action.x, y: action.y,
        button: action.button || (action.event === 'mouseMoved' ? 'none' : 'left'),
        buttons: Number(action.buttons) || 0, clickCount: action.event === 'mouseMoved' ? 0 : action.clickCount || 1,
      });
    }
    if (action.type === 'wheel') {
      let x = Math.max(-20000, Math.min(20000, Number(action.deltaX) || 0));
      let y = Math.max(-20000, Math.min(20000, Number(action.deltaY) || 0));
      while (Math.abs(x) + Math.abs(y) > 0) {
        this.checkInput(action);
        const deltaX = Math.max(-1800, Math.min(1800, x)), deltaY = Math.max(-1800, Math.min(1800, y));
        await this.pageCall(targetId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: action.x, y: action.y, deltaX, deltaY });
        x -= deltaX; y -= deltaY;
      }
      return { ok: true };
    }
    if (action.type === 'text') {
      if (typeof action.text !== 'string' || action.text.length > 100000) throw new Error('文字太长');
      return this.pageCall(targetId, 'Input.insertText', { text: action.text });
    }
    if (action.type === 'key') {
      if (!['keyDown', 'keyUp'].includes(action.event) || typeof action.key !== 'string') throw new Error('按键格式不正确');
      const modifiers = Number(action.modifiers) & 15;
      const special = { Enter: 13, Tab: 9, Backspace: 8, Delete: 46, Escape: 27, ArrowLeft: 37,
        ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34 };
      const commands = action.event === 'keyDown' && modifiers & 4
        ? ({ a: ['selectAll'], c: ['copy'], x: ['cut'], v: ['paste'], z: modifiers & 8 ? ['redo'] : ['undo'] }[action.key.toLowerCase()] || []) : [];
      return this.pageCall(targetId, 'Input.dispatchKeyEvent', {
        type: action.event, key: action.key, code: action.code || '',
        windowsVirtualKeyCode: special[action.key] || (action.key.length === 1 ? action.key.toUpperCase().charCodeAt(0) : 0),
        modifiers, commands,
      });
    }
    throw new Error('操作暂不支持');
  }
  async evaluate(targetId, expression) {
    const result = await this.pageCall(targetId, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error('页面脚本执行失败');
    return result.result.value;
  }
  async close() {
    this.disposed = true;
    if (this.authorized && this.socket?.readyState === WebSocket.OPEN) {
      await Promise.allSettled([...this.tabs.values()].map(async tab => {
        if (!tab.sessionId) return;
        if (tab.targetId === this.selected) {
          await this.call('Page.stopScreencast', {}, tab.sessionId);
          await this.call('Emulation.setFocusEmulationEnabled', { enabled: false }, tab.sessionId);
        }
        await this.call('Page.setInterceptFileChooserDialog', { enabled: false }, tab.sessionId);
        await this.call('Target.detachFromTarget', { sessionId: tab.sessionId });
      }));
      await this.call('Browser.setDownloadBehavior', { behavior: 'default' }).catch(() => {});
    }
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('浏览器连接已取消')); }
    this.pending.clear(); this.socket?.close(); this.ready = false; this.authorized = false;
  }
}
export function normalizeUrl(value) {
  const input = String(value || '').trim();
  if (input === 'about:blank') return input;
  const url = new URL(/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(input) ? input
    : /^(localhost|127\.0\.0\.1)(:|\/|$)/.test(input) ? 'http://' + input : 'https://' + input);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('请输入 http 或 https 网页地址');
  return url.href;
}
