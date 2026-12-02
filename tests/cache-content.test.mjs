import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildManifest } from '../scripts/manifest_plugin.mjs';
import { registerNativeTs } from './native-ts.mjs';
registerNativeTs();
const { bakeCacheKey } = await import('../src/app/cache.ts');
const root = await mkdtemp(path.join(tmpdir(), 'endfield-cache-regression-'));
try {
  for (const dir of [
    'assets/blueprint_source',
    'assets/item',
    'assets/blueprint_presentation',
    'assets/preview_frame',
    'data/tables',
    'examples',
    'src/bake/python',
  ]) {
    await mkdir(path.join(root, dir), { recursive: true });
  }
  for (const file of ['data/icon_audit.json', 'data/building_item_fallbacks.json', 'examples/demo_blueprint.json']) {
    await writeFile(path.join(root, file), '{}');
  }
  const input = path.join(root, 'data/tables/test.json');
  await writeFile(input, '{"name":"old"}');
  const before = await buildManifest(root);
  const keyBefore = await bakeCacheKey({ pyodideVersion: 'test', contentDigest: before.contentDigest });
  await writeFile(input, '{"name":"new"}');
  const after = await buildManifest(root);
  assert.equal(before.count, after.count);
  assert.equal(before.bytes, after.bytes);
  assert.notEqual(before.contentDigest, after.contentDigest);
  assert.notEqual(keyBefore, await bakeCacheKey({ pyodideVersion: 'test', contentDigest: after.contentDigest }));
  assert.deepEqual(after, await buildManifest(root));
  await assert.rejects(bakeCacheKey({ pyodideVersion: 'test', contentDigest: '' }));
  console.log(JSON.stringify({ suite: 'cache-content', passed: 6, failed: 0 }));
} finally {
  // root is the exact newly created mkdtemp directory under the OS temporary directory.
  await rm(root, { recursive: true, force: true });
}
