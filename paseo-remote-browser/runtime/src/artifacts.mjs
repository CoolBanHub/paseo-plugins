import { mkdir, realpath, lstat, copyFile, constants } from 'node:fs/promises';
import { join, resolve, dirname, relative, sep, basename } from 'node:path';
import { randomUUID } from 'node:crypto';

export const artifactsDirectory = root => join(root, 'artifacts');
const inside = (base, path) => path.startsWith(base + sep);
async function baseDirectory(root) {
  const base = artifactsDirectory(root);
  await mkdir(base, { recursive: true, mode: 0o700 });
  const realBase = await realpath(base);
  if (realBase !== join(await realpath(root), 'artifacts')) throw new Error('无法使用此文件位置');
  return { base: realBase, realBase };
}
export async function artifactOutputPath(root, name) {
  if (typeof name !== 'string' || !name) throw new Error('文件名称无效');
  const { base, realBase } = await baseDirectory(root), path = resolve(base, name);
  if (!inside(base, path)) throw new Error('无法使用此文件位置');
  // Check each component before creating descendants; mkdir(recursive) alone
  // would follow a pre-existing symlink and create directories outside the root.
  let directory = base;
  for (const component of relative(base, dirname(path)).split(sep).filter(Boolean)) {
    directory = join(directory, component);
    try { await mkdir(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!(await lstat(directory)).isDirectory()) throw new Error('无法使用此文件位置');
    const canonical = await realpath(directory);
    if (!inside(realBase, canonical)) throw new Error('无法使用此文件位置');
  }
  const parent = await realpath(dirname(path));
  if (parent !== realBase && !inside(realBase, parent)) throw new Error('无法使用此文件位置');
  return join(parent, basename(path));
}
export async function readableArtifactPath(root, requested) {
  const { realBase } = await baseDirectory(root), path = resolve(root, requested);
  if (!/\.(png|jpe?g|webp|json|txt|gz|mp4|heapsnapshot|html)$/.test(path)) throw new Error('无法读取该文件');
  const resolved = await realpath(path);
  if (!inside(realBase, resolved) || !(await lstat(resolved)).isFile()) throw new Error('无法读取该文件');
  return resolved;
}
export async function exportDownload(root, file, requested) {
  const output = await artifactOutputPath(root, requested ?? `${randomUUID()}-${basename(file.name)}`);
  // Never follow an existing destination symlink or overwrite another output.
  await copyFile(join(root, 'downloads', file.id), output, constants.COPYFILE_EXCL);
  return { ...file, filePath: output, bytes: (await lstat(output)).size };
}
