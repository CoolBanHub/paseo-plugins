import http from 'node:http';
import { readFile, writeFile, mkdir, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { readableArtifactPath } from './artifacts.mjs';
import { join, basename, resolve, sep } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { BrowserConnection, BROWSER_MODES } from './connection.mjs';
import { runtimeHome, publicRoot } from './config.mjs';
import { extraTools, runExtra } from './extra-tools.mjs';

const root = runtimeHome();
await mkdir(root, { recursive: true, mode: 0o700 });
const token = randomBytes(24).toString('hex');
const clients = new Set();
const connection = new BrowserConnection({ home: root, ...(process.env.REMOTE_BROWSER_PROFILE ? { profileDirectory: () => resolve(process.env.REMOTE_BROWSER_PROFILE) } : {}),
  ...(process.env.REMOTE_BROWSER_DEDICATED_PROFILE ? { dedicatedProfile: resolve(process.env.REMOTE_BROWSER_DEDICATED_PROFILE) } : {}),
  ...(process.env.REMOTE_BROWSER_CHROME_PROFILES ? { chromeProfiles: resolve(process.env.REMOTE_BROWSER_CHROME_PROFILES) } : {}),
  ...(process.env.REMOTE_BROWSER_EGO_PROFILES ? { egoProfiles: resolve(process.env.REMOTE_BROWSER_EGO_PROFILES) } : {}) });
connection.on('diagnostic', value => console.error(JSON.stringify(value)));
let context, origin, closed = false, queue = Promise.resolve(), runtimeWrites = Promise.resolve();
let aiPaused = false, activeTool = null, commands = 0, lastError = '', pollVersion = 0;
const history = [];
const labels = { click: '点击元素', drag: '拖拽元素', fill: '填写输入框', fill_form: '填写表单',
  hover: '悬停元素', press_key: '键盘操作', type_text: '输入文字', upload_file: '上传文件',
  handle_dialog: '处理弹窗', close_page: '关闭标签', list_pages: '读取标签列表',
  navigate_page: '网页导航', new_page: '新建标签', select_page: '切换标签', wait_for: '等待页面',
  take_snapshot: '读取页面', take_screenshot: '页面截图', evaluate_script: '执行页面脚本',
  resize_page: '调整页面尺寸', emulate: '页面环境', list_console_messages: '读取控制台',
  list_network_requests: '读取网络请求', get_network_request: '检查网络请求' };
function send(response, code, value, type = 'application/json; charset=utf-8') {
  response.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  response.end(typeof value === 'string' ? value : JSON.stringify(value));
}
async function sendFile(response, path, name) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const info = await file.stat(); if (!info.isFile()) throw new Error('无法读取该文件');
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': info.size,
      ...(name ? { 'Content-Disposition': "attachment; filename=\"download\"; filename*=UTF-8''" + encodeURIComponent(name) } : {}) });
    await pipeline(file.createReadStream(), response);
  } finally { await file.close().catch(() => {}); }
}
function event(client, name, value) {
  if (client.destroyed || client.writableLength > 256 * 1024) return;
  client.write('event: ' + name + '\ndata: ' + JSON.stringify(value) + '\n\n');
}
function frame(client, value) {
  if (!value || client.frameInFlight || client.destroyed || client.writableLength > 256 * 1024) return;
  client.frameInFlight = value.sequence; event(client, 'frame', value);
}
function broadcast(name, value) { for (const client of clients) event(client, name, value); }
function enqueue(run) {
  const next = queue.then(run); queue = next.catch(() => {}); return next;
}
function fenced(object, id) {
  return new Proxy(object, { get(target, key) {
    const value = Reflect.get(target, key);
    if (typeof value !== 'function') return value;
    return (...args) => { connection.assert(id); return value.apply(target, args); };
  } });
}
connection.on('resources', ({ id, browser, tools }) => {
  context = { id, browser: fenced(browser, id), tools: fenced(tools, id), mappings: new Map() };
  history.length = 0; aiPaused = false; activeTool = null; commands = 0; lastError = '';
  for (const client of clients) client.frameInFlight = 0;
  const valid = () => connection.id === id;
  browser.on('frame', value => { if (valid()) for (const client of clients) frame(client, { ...value, connectionId: id }); });
  browser.on('tabs', value => { if (valid()) broadcast('tabs', { ...value, connectionId: id }); });
  browser.on('selection', value => {
    if (valid()) for (const client of clients) { client.frameInFlight = 0; event(client, 'selection', { ...value, connectionId: id }); }
  });
  browser.on('page-error', value => { if (valid()) console.error(JSON.stringify({ phase: 'page_initialization', ...value })); });
  browser.on('status', value => {
    if (valid() && value.status === 'initializing') connection.update('preparing_pages', '授权已通过，正在读取原有 Chrome 标签页');
    if (valid() && value.status === 'disconnected' && connection.status === 'connected')
      connection.update('disconnected', '源浏览器连接已断开，请重新接入');
  });
  browser.on('notice', () => { if (valid()) broadcast('notice', { text: '页面状态正在更新，请稍后重试' }); });
  browser.on('downloads', value => { if (valid()) broadcast('downloads', value); });
});
function saveRuntime() {
  const session = { origin, token, connectionId: connection.id };
  const runtime = { pid: process.pid, viewerUrl: origin + '/', hostname: hostname(), connection: connection.state(), version: '0.1.0' };
  const next = runtimeWrites.then(async () => {
    await writeFile(join(root, 'agent-session.json'), JSON.stringify(session), { mode: 0o600 });
    await writeFile(join(root, 'runtime.json'), JSON.stringify(runtime, null, 2), { mode: 0o600 });
  });
  runtimeWrites = next.catch(() => {}); return next;
}
connection.on('state', () => { broadcast('state', safeState()); void saveRuntime().catch(() => {}); });
function safeState() {
  const browser = connection.browser, tools = connection.tools;
  return { status: connection.status, connection: connection.state(), connectionId: connection.id,
    hostname: hostname(), platform: process.platform, tabs: browser?.list() || [],
    ...(browser?.selection() || { targetId: null, generation: 0 }), frames: browser?.sequence || 0, commands,
    frameAgeMs: browser?.lastFrame ? Date.now() - browser.lastFrame.at : null,
    clients: clients.size, toolCount: connection.status === 'connected' ? tools.tools.length + extraTools.length : 0,
    aiPaused, activeTool, downloads: [...(browser?.downloads.values() || [])], history: history.slice(-12), lastError };
}
function requireConnection(request, requireReady = true) {
  const id = request.headers['x-browser-connection'];
  connection.assert(id);
  if (requireReady && connection.status !== 'connected') throw new Error('请先连接浏览器并完成源端授权');
  return context;
}
async function ready(ctx) {
  const initial = [...ctx.browser.tabs.values()].find(tab => tab.url === origin + '/source') || [...ctx.browser.tabs.values()].find(tab => !tab.unavailable);
  if (initial) await ctx.browser.select(initial.targetId);
  connection.assert(ctx.id);
}
function beginConnect(value) {
  const promise = connection.connect({ mode: value.mode, profile: value.profile, channel: value.channel, sourceUrl: process.env.REMOTE_BROWSER_PACKAGED === '1' ? 'about:blank' : origin + '/source' }, ready);
  promise.catch(() => {});
  return promise;
}
function authorized(request) {
  return request.headers['x-browser-session'] === token
    && (!request.headers.origin || request.headers.origin === origin);
}
async function body(request, maximum = 24 * 1024 * 1024) {
  let size = 0; const chunks = [];
  for await (const chunk of request) {
    size += chunk.length; if (size > maximum) throw new Error('文件大小上限为 16 MB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}
const textResult = result => (result.content || []).filter(item => item.type === 'text').map(item => item.text).join('\n');
async function syncMappings(ctx) {
  const { browser, tools, mappings } = ctx;
  const pages = await tools.call('list_pages', {});
  connection.assert(ctx.id);
  const entries = pages.structuredContent?.pages;
  if (!Array.isArray(entries)) throw new Error('浏览器标签列表格式不兼容');
  const identities = await tools.pageTargets(entries.map(page => page.id));
  connection.assert(ctx.id);
  mappings.clear();
  for (const [pageId, targetId] of identities) {
    if (targetId && browser.tabs.has(targetId) && !browser.tabs.get(targetId).unavailable) mappings.set(pageId, targetId);
  }
  return pages;
}
async function pageIdForTarget(ctx, targetId) {
  const { mappings } = ctx;
  for (const [pageId, target] of mappings) if (target === targetId) return pageId;
  await syncMappings(ctx);
  connection.assert(ctx.id);
  for (const [pageId, target] of mappings) if (target === targetId) return pageId;
  throw new Error('标签身份尚未就绪；如有网页弹窗，请先在画面中处理');
}
async function runTool(ctx, name, args = {}) {
  const { browser, tools, mappings } = ctx;
  connection.assert(ctx.id);
  if (aiPaused) throw new Error('AI 操作已暂停，请先恢复');
  if (![...tools.tools, ...extraTools].some(tool => tool.name === name)) throw new Error('浏览器不支持这个工具');
  if (args.targetId) { args = { ...args, pageId: await pageIdForTarget(ctx, args.targetId) }; delete args.targetId; }
  if (Number.isFinite(args.pageId)) {
    if (!mappings.has(args.pageId) || !browser.tabs.has(mappings.get(args.pageId))) await syncMappings(ctx);
    const targetId = mappings.get(args.pageId);
    if (!targetId) throw new Error('目标标签已关闭或已被替换');
    if (name !== 'handle_dialog') await browser.select(targetId);
  }
  const record = { id: randomUUID(), name, label: labels[name] || name, phase: 'running', at: Date.now() };
  activeTool = record; broadcast('activity', { activeTool, aiPaused, history: history.slice(-12) });
  try {
    let result;
    const shortcut = name === 'press_key' && process.platform === 'darwin'
      ? String(args.key || '').match(/^Meta\+(Shift\+)?([ACXVZ])$/i) : null;
    if (extraTools.some(tool => tool.name === name)) {
      result = await runExtra(name, args, { browser, tools, targetId: mappings.get(args.pageId) });
    } else if (name === 'fill_form' && process.platform === 'darwin') {
      result = { content: [{ type: 'text', text: 'Successfully filled out the form' }] };
      for (const element of args.elements || []) {
        const hovered = await tools.call('hover', { pageId: args.pageId, uid: element.uid });
        if (hovered.isError) { result = hovered; break; }
        const filled = await tools.call('fill', { pageId: args.pageId, uid: element.uid, value: element.value });
        if (filled.isError) { result = filled; break; }
      }
      if (!result.isError && args.includeSnapshot)
        result.content.push(...(await tools.call('take_snapshot', { pageId: args.pageId })).content);
    } else if (name === 'fill') {
      const hovered = await tools.call('hover', { pageId: args.pageId, uid: args.uid });
      result = hovered.isError ? hovered : await tools.call(name, args);
    } else if (shortcut) {
      const key = shortcut[2].toLowerCase();
      const command = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: shortcut[1] ? 'redo' : 'undo' }[key];
      const targetId = mappings.get(args.pageId), modifiers = 4 | (shortcut[1] ? 8 : 0);
      const params = { key, code: 'Key' + key.toUpperCase(), windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), modifiers };
      await browser.pageCall(targetId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...params, commands: [command] });
      await browser.pageCall(targetId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...params });
      result = { content: [{ type: 'text', text: 'Successfully pressed key: ' + args.key }] };
      if (args.includeSnapshot) result.content.push(...(await tools.call('take_snapshot', { pageId: args.pageId })).content);
    } else result = await tools.call(name, args);
    connection.assert(ctx.id);
    record.phase = result.isError ? 'failed' : 'done';
    if (['new_page', 'close_page', 'list_pages', 'select_page'].includes(name)) {
      const pages = await syncMappings(ctx);
      const match = textResult(pages).match(/^(\d+): .*\[selected\]/m);
      const targetId = match ? mappings.get(Number(match[1])) : null;
      if (targetId && name !== 'list_pages') await browser.select(targetId);
    }
    if (['navigate_page', 'resize_page', 'emulate', 'take_screenshot', 'screencast_stop'].includes(name)
      && browser.selected && !browser.tabs.get(browser.selected)?.dialog)
      await browser.refreshStream();
    await browser.metadata(browser.selected);
    await browser.history();
    return result;
  } catch (error) { record.phase = 'failed'; throw error; }
  finally {
    if (connection.id === ctx.id) {
    record.finishedAt = Date.now(); history.push(record);
    while (history.length > 30) history.shift();
    if (activeTool === record) activeTool = null;
    broadcast('activity', { activeTool, aiPaused, history: history.slice(-12) });
    }
  }
}
const server = http.createServer(async (request, response) => {
  let canceled = false;
  response.on('close', () => { if (!response.writableFinished) canceled = true; });
  try {
    if (request.headers.host !== new URL(origin).host) return send(response, 403, { error: '仅限本机连接' });
    const url = new URL(request.url, origin);
    if (process.env.REMOTE_BROWSER_PACKAGED === '1' && ['/', '/source', '/lab', '/next', '/sample-download', '/sample-api'].includes(url.pathname))
      return send(response, 404, { error: '页面不存在' });
    if (request.method === 'GET' && ['/', '/source', '/lab', '/next'].includes(url.pathname)) {
      const name = url.pathname === '/' ? 'viewer.html' : url.pathname === '/source' ? 'source.html' : 'lab.html';
      const html = (await readFile(join(publicRoot, name === 'viewer.html' ? name : 'fixtures/' + name), 'utf8')).replaceAll('__TOKEN__', token)
        .replaceAll('__SOURCE_HOST__', hostname().replace(/[<>&"']/g, ''));
      return send(response, 200, html, 'text/html; charset=utf-8');
    }
    if (request.method === 'GET' && url.pathname === '/sample-download') {
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="mac-mini-demo.txt"' });
      return response.end('Mac mini remote browser download verified.\n远程下载测试成功。\n');
    }
    if (request.method === 'GET' && url.pathname === '/sample-api') return send(response, 200, { ok: true, host: hostname() });
    if (request.method === 'GET' && url.pathname === '/state') {
      if (!authorized(request)) return send(response, 403, { error: '操作未授权' });
      return send(response, 200, safeState());
    }
    if (request.method === 'GET' && url.pathname === '/bridge-viewer') {
      if (!authorized(request)) return send(response, 403, { error: '操作未授权' });
      const html = (await readFile(join(publicRoot, 'viewer.html'), 'utf8'))
        .replaceAll('__SOURCE_HOST__', hostname().replace(/[<>&"']/g, ''));
      return send(response, 200, { html });
    }
    if (request.method === 'GET' && url.pathname === '/poll') {
      if (!authorized(request)) return send(response, 403, { error: '操作未授权' });
      const latest = connection.browser?.lastFrame;
      const changed = latest && (url.searchParams.get('connectionId') !== connection.id || latest.sequence > Number(url.searchParams.get('after') || 0));
      return send(response, 200, { version: ++pollVersion, state: safeState(), frame: changed ? { ...latest, connectionId: connection.id } : null });
    }
    if (request.method === 'GET' && url.pathname === '/tools') {
      if (!authorized(request)) return send(response, 403, { error: '操作未授权' });
      const { tools } = requireConnection(request);
      return send(response, 200, { tools: [...tools.tools, ...extraTools], provider: 'Chrome DevTools MCP 1.13.0 + remote page controls' });
    }
    if (request.method === 'GET' && url.pathname.startsWith('/downloads/')) {
      if (!authorized(request) && url.searchParams.get('token') !== token) return send(response, 403, { error: '操作未授权' });
      const { browser } = requireConnection(request);
      const item = browser.downloads.get(url.pathname.slice('/downloads/'.length));
      if (!item || item.state !== 'completed') return send(response, 404, { error: '文件尚未下载完成' });
      const path = join(root, 'downloads', item.id);
      return await sendFile(response, path, item.name);
    }
    if (request.method === 'GET' && url.pathname === '/artifact') {
      if (!authorized(request)) return send(response, 403, { error: '操作未授权' });
      requireConnection(request);
      let path;
      try { path = await readableArtifactPath(root, url.searchParams.get('path') || ''); }
      catch { return send(response, 403, { error: '无法读取该文件' }); }
      return await sendFile(response, path);
    }
    if (request.method === 'GET' && url.pathname === '/events') {
      if (url.searchParams.get('token') !== token) return send(response, 403, { error: '会话已失效，请刷新页面' });
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      response.viewerId = url.searchParams.get('viewer'); response.frameInFlight = 0; clients.add(response);
      event(response, 'state', safeState());
      if (connection.browser?.lastFrame) frame(response, { ...connection.browser.lastFrame, connectionId: connection.id });
      request.on('close', () => clients.delete(response)); return;
    }
    if (request.method !== 'POST') return send(response, 404, { error: '页面不存在' });
    if (!authorized(request)) return send(response, 403, { error: '操作未授权' });
    const value = await body(request);
    if (url.pathname === '/connect') {
      if (!BROWSER_MODES.includes(value.mode)) throw new Error('请选择浏览器接入方式');
      if (value.channel && !['stable', 'beta', 'dev', 'canary'].includes(value.channel)) throw new Error('不支持这个 Chrome 通道');
      if (connection.id || connection.status === 'disconnecting') throw new Error('请先断开现有连接');
      beginConnect(value); return send(response, 202, safeState());
    }
    if (url.pathname === '/disconnect') {
      if (connection.id) connection.assert(request.headers['x-browser-connection']);
      await connection.disconnect(); context = null; return send(response, 200, safeState());
    }
    const ctx = requireConnection(request, url.pathname !== '/frame-ack');
    const { browser } = ctx;
    if (url.pathname === '/frame-ack') {
      for (const client of clients) if (client.viewerId === value.viewerId && client.frameInFlight === value.sequence) {
        client.frameInFlight = 0;
        if (browser.lastFrame?.sequence > value.sequence) frame(client, { ...browser.lastFrame, connectionId: ctx.id });
      }
      return send(response, 200, { ok: true });
    }
    if (url.pathname === '/control') {
      aiPaused = value.paused === true;
      broadcast('activity', { aiPaused, activeTool, history: history.slice(-12) });
      return send(response, 200, { ok: true, aiPaused,
        message: activeTool && aiPaused ? '已暂停新操作；正在执行的操作结束后再接管' : '已更新控制状态' });
    }
    if (url.pathname === '/transfer') {
      if (!Array.isArray(value.files) || value.files.length > 12) throw new Error('请选择文件');
      await mkdir(join(root, 'uploads'), { recursive: true });
      const paths = [];
      for (const item of value.files) {
        if (typeof item.data !== 'string' || item.data.length > 22 * 1024 * 1024) throw new Error('文件太大');
        const directory = join(root, 'uploads', randomUUID());
        await mkdir(directory);
        const path = join(directory, basename(String(item.name || 'upload')).replace(/[\0\r\n]/g, '_'));
        await writeFile(path, Buffer.from(item.data, 'base64'), { mode: 0o600 }); paths.push(path);
      }
      return send(response, 200, { paths });
    }
    if (url.pathname === '/action') {
      // A browser the person uses on the Host keeps its own window size.
      if (value.type === 'viewport' && !connection.state().ownsBrowser) throw new Error('不调整用户自己浏览器的页面尺寸');
      if (value.type === 'files') for (const path of value.paths || [])
        if (!resolve(path).startsWith(join(root, 'uploads') + sep)) throw new Error('请先将文件传到源电脑');
      const run = async () => {
        if (request.aborted || canceled) throw new Error('操作已取消');
        connection.assert(ctx.id);
        if (value.type === 'batch') {
          if (!Array.isArray(value.actions) || !value.actions.length || value.actions.length > 32 || value.actions.some(item => !item || !['mouse', 'wheel', 'key', 'text'].includes(item.type))) throw new Error('浏览器操作批次无效');
          const results = [];
          for (const item of value.actions) {
            try { connection.assert(ctx.id); const result = await browser.action(item); connection.assert(ctx.id); commands++; results.push({ ok: true, result: result || { ok: true } }); }
            catch (error) { results.push({ ok: false, error: error.message }); }
          }
          return { results };
        }
        const result = await browser.action(value); connection.assert(ctx.id); commands++; return result || { ok: true };
      };
      return send(response, 200, await (value.type === 'dialog' ? run() : enqueue(run)));
    }
    if (url.pathname === '/tools/call') {
      const run = () => { if (canceled) throw new Error('操作已取消'); return runTool(ctx, value.name, value.arguments || {}); };
      return send(response, 200, await (value.name === 'handle_dialog' ? run() : enqueue(run)));
    }
    return send(response, 404, { error: '操作不存在' });
  } catch (error) { if (!response.headersSent) send(response, 400, { error: error.message }); else response.end(); }
});
server.listen(Number(process.env.REMOTE_BROWSER_PORT) || 0, '127.0.0.1', async () => {
  origin = 'http://127.0.0.1:' + server.address().port;
  await saveRuntime();
  console.log(JSON.stringify({ pid: process.pid, viewerUrl: origin + '/', version: '0.1.0' }));
  if (process.argv.includes('--demo')) beginConnect({ mode: 'demo' });
});
const heartbeat = setInterval(() => {
  for (const client of clients) event(client, 'heartbeat', { status: connection.status, at: Date.now() });
}, 3000);
async function shutdown() {
  if (closed) return;
  closed = true; clearInterval(heartbeat);
  await connection.disconnect();
  for (const client of clients) client.end();
  server.close();
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
process.on('disconnect', shutdown);
