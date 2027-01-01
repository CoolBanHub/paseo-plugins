// Pinned chrome-devtools-mcp 1.13.0 adapter. Resolve page IDs from its browser
// context over the private child IPC channel, never from page-owned JavaScript.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const source = dirname(require.resolve('chrome-devtools-mcp'));
const { McpContext } = await import(pathToFileURL(join(source, 'McpContext.js')));
const create = McpContext.create;
let context;
McpContext.create = function (...args) {
  context = Reflect.apply(create, this, args);
  McpContext.create = create;
  return context;
};
process.on('message', message => {
  if (message?.type !== 'page-targets' || !Number.isSafeInteger(message.id) || !Array.isArray(message.pages)) return;
  const pages = message.pages.slice(0, 10000).filter(Number.isSafeInteger).map(id => {
    try { return [id, context.getPageById(id).targetId]; } catch { return [id, null]; }
  });
  if (process.connected) process.send({ type: 'page-targets', id: message.id, pages });
});
process.on('disconnect', () => process.kill(process.pid, 'SIGTERM'));
await import(pathToFileURL(join(source, 'bin/chrome-devtools-mcp.js')));
