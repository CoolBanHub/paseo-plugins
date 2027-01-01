import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = process.env.REMOTE_BROWSER_BUNDLE_ROOT || dirname(dirname(fileURLToPath(import.meta.url)));
export const publicRoot = join(projectRoot, 'public');

export function runtimeHome(env = process.env) {
  return resolve(env.REMOTE_BROWSER_HOME || join(projectRoot, '.local'));
}

export function chromeProfileDirectory(channel = 'stable', env = process.env, os = platform()) {
  if (!['stable', 'beta', 'dev', 'canary'].includes(channel)) throw new Error('不支持这个 Chrome 版本通道');
  if (os === 'darwin') {
    const directory = { stable: 'Chrome', beta: 'Chrome Beta', dev: 'Chrome Dev', canary: 'Chrome Canary' }[channel];
    return join(env.HOME || homedir(), 'Library', 'Application Support', 'Google', directory);
  }
  if (os === 'win32') {
    if (!env.LOCALAPPDATA) throw new Error('无法确定 Chrome 配置位置');
    const directory = { stable: 'Chrome', beta: 'Chrome Beta', dev: 'Chrome Dev', canary: 'Chrome SxS' }[channel];
    return join(env.LOCALAPPDATA, 'Google', directory, 'User Data');
  }
  const directory = { stable: 'google-chrome', beta: 'google-chrome-beta', dev: 'google-chrome-unstable' }[channel];
  if (!directory) throw new Error('当前系统不支持这个 Chrome 通道');
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), directory);
}

export function chromeExecutable(env = process.env, os = platform()) {
  if (env.REMOTE_BROWSER_CHROME) return resolve(env.REMOTE_BROWSER_CHROME);
  if (os === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (os === 'win32') return join(env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');
  return '/usr/bin/google-chrome';
}

/** Ego Lite (Citro Labs), a Chromium browser: its application and its own data root (macOS). */
export const EGO_APPLICATION = '/Applications/ego lite.app';
export function egoExecutable(env = process.env, os = platform()) {
  if (env.REMOTE_BROWSER_EGO) return resolve(env.REMOTE_BROWSER_EGO);
  if (os === 'darwin') return join(EGO_APPLICATION, 'Contents', 'MacOS', 'ego lite');
  throw Object.assign(new Error('当前系统还不支持 Ego 浏览器'), { code: 'browser_setup_required' });
}
export function egoProfileDirectory(env = process.env, os = platform()) {
  if (env.REMOTE_BROWSER_EGO_PROFILE) return resolve(env.REMOTE_BROWSER_EGO_PROFILE);
  if (os === 'darwin') return join(env.HOME || homedir(), 'Library', 'Application Support', 'Citro Labs', 'ego lite');
  throw Object.assign(new Error('当前系统还不支持 Ego 浏览器'), { code: 'browser_setup_required' });
}
