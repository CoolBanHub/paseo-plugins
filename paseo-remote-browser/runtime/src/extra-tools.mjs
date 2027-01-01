import { exportDownload } from './artifacts.mjs';
const number = { type: 'number' }, string = { type: 'string' };
const page = { pageId: { ...number, description: 'Page ID returned by list_pages.' } };
function tool(name, description, properties, required) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
export const extraTools = [
  tool('click_at', 'Click CSS viewport coordinates in the remote page. Use a current viewport screenshot.', {
    ...page, x: number, y: number, button: { type: 'string', enum: ['left', 'right', 'middle'] }, dblClick: { type: 'boolean' },
  }, ['pageId', 'x', 'y']),
  tool('scroll', 'Scroll the remote page, optionally at a specific viewport position.', {
    ...page, deltaX: number, deltaY: number, x: number, y: number,
  }, ['pageId', 'deltaY']),
  tool('mouse_move', 'Move the mouse over CSS viewport coordinates in the remote page.', {
    ...page, x: number, y: number,
  }, ['pageId', 'x', 'y']),
  tool('mouse_drag', 'Drag between CSS viewport coordinates, including canvas and drawing interfaces.', {
    ...page, fromX: number, fromY: number, toX: number, toY: number, steps: { type: 'integer', minimum: 2, maximum: 60 },
  }, ['pageId', 'fromX', 'fromY', 'toX', 'toY']),
  tool('key_event', 'Hold or release a keyboard key on the remote page. Use press_key for ordinary shortcuts.', {
    ...page, key: string, code: string, event: { type: 'string', enum: ['keyDown', 'keyUp'] },
    modifiers: { type: 'integer', minimum: 0, maximum: 15, description: 'Alt=1, Control=2, Meta=4, Shift=8.' },
  }, ['pageId', 'key', 'event']),
  tool('select_option', 'Select native HTML options by value, visible label, or zero-based index. uid comes from take_snapshot.', {
    ...page, uid: string, value: string, label: string, index: { type: 'integer', minimum: 0 },
  }, ['pageId', 'uid']),
  tool('page_fetch', 'Fetch in the remote page with its cookies, origin and CORS rules. Returns status, headers and text.', {
    ...page, url: string, method: string, body: string, headers: { type: 'object', additionalProperties: { type: 'string' } },
  }, ['pageId', 'url']),
  tool('download_list', 'List files downloaded by the remote browser and their completion state.', {}, []),
  tool('download_file', 'Export a completed browser download to a source-host artifact file. filePath is relative to the source runtime artifacts directory. Returns the saved filePath.', {
    id: string, filePath: string,
  }, ['id']),
];
const result = value => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] });
export async function runExtra(name, args, { browser, tools, targetId }) {
  if (name === 'download_list') return result([...browser.downloads.values()]);
  if (name === 'download_file') {
    const file = browser.downloads.get(args.id);
    if (!file || file.state !== 'completed') throw new Error('下载尚未完成');
    return result(await exportDownload(browser.root, file, args.filePath));
  }
  if (name === 'page_fetch') {
    const input = JSON.stringify({ url: args.url, method: args.method || 'GET', body: args.body, headers: args.headers });
    return tools.call('evaluate_script', { pageId: args.pageId, waitForStableDom: false,
      function: 'async () => {const p=' + input + ';const r=await fetch(p.url,{method:p.method,body:p.body,headers:p.headers,signal:AbortSignal.timeout(15000)});const text=await r.text();return {ok:r.ok,status:r.status,url:r.url,headers:Object.fromEntries(r.headers),body:text.slice(0,1000000),truncated:text.length>1000000}}' });
  }
  if (name === 'select_option') {
    if (['value', 'label', 'index'].filter(key => args[key] !== undefined).length !== 1)
      throw new Error('请指定 value、label 或 index 中的一项');
    const option = JSON.stringify({ value: args.value, label: args.label, index: args.index });
    return tools.call('evaluate_script', { pageId: args.pageId, args: [args.uid],
      function: '(el) => {if(!(el instanceof HTMLSelectElement))throw new Error("目标不是原生选项框");const p=' + option + ';const option=[...el.options].find((item,index)=>p.value!==undefined?item.value===p.value:p.label!==undefined?item.textContent.trim()===p.label:index===p.index);if(!option||option.disabled)throw new Error("未找到可用选项");el.value=option.value;el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}));return {value:el.value,label:option.textContent.trim()}}' });
  }
  if (!browser.lastFrame || browser.lastFrame.targetId !== targetId) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { browser.off('frame', onFrame); reject(new Error('请等待目标页面的首帧')); }, 6000);
      const onFrame = value => { if (value.targetId === targetId) { clearTimeout(timer); browser.off('frame', onFrame); resolve(); } };
      browser.on('frame', onFrame);
    });
  }
  const bound = browser.selection(), dimensions = browser.lastFrame;
  const action = value => browser.action({ ...bound, ...value });
  if (name === 'key_event') {
    await action({ type: 'key', ...args }); return result('Keyboard event sent.');
  }
  if (name === 'mouse_move') {
    await action({ type: 'mouse', event: 'mouseMoved', x: args.x, y: args.y, button: 'none', buttons: 0 });
    return result('Pointer moved.');
  }
  if (name === 'scroll') {
    let x = Number(args.deltaX) || 0, y = Number(args.deltaY) || 0;
    if (Math.abs(x) > 20000 || Math.abs(y) > 20000) throw new Error('单次滚动距离太大');
    while (Math.abs(x) + Math.abs(y) > 0) {
      const deltaX = Math.max(-1800, Math.min(1800, x)), deltaY = Math.max(-1800, Math.min(1800, y));
      await action({ type: 'wheel', x: args.x ?? dimensions.width / 2, y: args.y ?? dimensions.height / 2, deltaX, deltaY });
      x -= deltaX; y -= deltaY;
    }
    return result('Page scrolled.');
  }
  if (name === 'click_at') {
    const button = args.button || 'left', buttons = button === 'right' ? 2 : button === 'middle' ? 4 : 1;
    for (let count = 1; count <= (args.dblClick ? 2 : 1); count++) {
      await action({ type: 'mouse', event: 'mousePressed', x: args.x, y: args.y, button, buttons, clickCount: count });
      await action({ type: 'mouse', event: 'mouseReleased', x: args.x, y: args.y, button, buttons: 0, clickCount: count });
    }
    return result('Coordinates clicked.');
  }
  if (name === 'mouse_drag') {
    const steps = Math.min(60, Math.max(2, Number(args.steps) || 12));
    await action({ type: 'mouse', event: 'mousePressed', x: args.fromX, y: args.fromY, button: 'left', buttons: 1 });
    try {
      for (let index = 1; index <= steps; index++) await action({ type: 'mouse', event: 'mouseMoved',
        x: args.fromX + (args.toX - args.fromX) * index / steps,
        y: args.fromY + (args.toY - args.fromY) * index / steps, button: 'left', buttons: 1 });
    } finally {
      if (browser.selected === bound.targetId && browser.generation === bound.generation)
        await action({ type: 'mouse', event: 'mouseReleased', x: args.toX, y: args.toY, button: 'left', buttons: 0 });
    }
    return result('Pointer drag completed.');
  }
  throw new Error('未知浏览器工具');
}
