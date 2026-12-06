#!/usr/bin/env node
/**
 * Official blueprint import: the game's own JSON (`{ index, blueprint: { nodes, points, coms } }`)
 * converted into this editor's layout, plus the zip reader used to open a whole export folder.
 */
import assert from 'node:assert/strict';
import { registerNativeTs } from './native-ts.mjs';
import { createChecks, report } from './harness.mjs';

registerNativeTs();
const { isOfficialBlueprint, officialToLayout, officialPoints, officialDirection, LINE_TEMPLATES } =
  await import('../src/core/official.ts');
const { validate } = await import('../src/core/validate.ts');
const { footprint } = await import('../src/core/geometry.ts');
const { readZipEntries } = await import('../src/app/zip.ts');

const checks = createChecks();

/** A device table just wide enough for the fixtures: two machines, one floor bus, one 3×1 port. */
const buildings = Object.fromEntries(
  [
    { id: 'furnance_1', w: 3, d: 3 },
    { id: 'log_hongs_bus', w: 4, d: 8 },
    { id: 'loader_1', w: 3, d: 1 },
  ].map(building => [building.id, { ...building, ports: [], products: [], rarity: 1 }]),
);

const device = (templateId, x, z, y, extra = {}) => ({
  templateId,
  productIcon: null,
  nodeId: 1,
  produceEnv: null,
  position: { x, z },
  direction: y === undefined ? {} : { y },
  directionIn: {},
  directionOut: {},
  points: [],
  coms: [],
  ...extra,
});

const belt = points => ({ ...device('grid_belt_01', 0, 0), position: {}, points });
const pipe = points => ({ ...device('log_pipe_01', 0, 0), position: {}, points });

const official = nodes => ({ index: 'EF01TEST', blueprint: { name: '测试蓝图', xLen: 20, zLen: 20, nodes } });

checks.check('detects the official wrapper and rejects a plain layout', () => {
  assert.equal(isOfficialBlueprint(official([])), true);
  assert.equal(isOfficialBlueprint({ name: 'x', size: { x: 1, z: 1 }, nodes: [], conveyors: [] }), false);
  assert.equal(isOfficialBlueprint(null), false);
  assert.equal(isOfficialBlueprint({ blueprint: { nodes: [] } }), false);
});

checks.check('omitted point coordinates mean zero, not "repeat the previous"', () => {
  // The document is protobuf JSON: fields equal to their zero value are dropped. `position: {}` on a
  // device at the origin proves it, so `{z: 7}` is the cell (0, 7), not (previous x, 7).
  assert.deepEqual(officialPoints([{ x: 3, z: 4 }, { z: 7 }, { x: 9, y: 3 }]), [
    { x: 3, z: 4 },
    { x: 0, z: 7 },
    { x: 9, z: 0 },
  ]);
});

checks.check('rotation is a quarter turn per 90 degrees', () => {
  assert.equal(officialDirection({ direction: { y: 0 } }), 0);
  assert.equal(officialDirection({ direction: { y: 90 } }), 1);
  assert.equal(officialDirection({ direction: { y: 180 } }), 2);
  assert.equal(officialDirection({ direction: { y: 270 } }), 3);
  assert.equal(officialDirection({ direction: {} }), 0);
  // A missing direction block means the untouched rotation.
  assert.equal(officialDirection({}), 0);
});

checks.check('devices keep their position, rotation and product icon', () => {
  const { layout, code } = officialToLayout(
    official([
      device('furnance_1', 4, 6, 90, { productIcon: 'item_iron_nugget' }),
      device('loader_1', 0, 0, undefined),
    ]),
    buildings,
  );
  assert.equal(code, 'EF01TEST');
  assert.equal(layout.name, '测试蓝图');
  assert.deepEqual(layout.size, { x: 20, z: 20 });
  // Two conversions stack up here: rows are mirrored (the document counts from the far side), and the
  // device's named corner walks around its footprint as it rotates — a 90° turn moves it to the far
  // row of the footprint, so the 3×3 furnace lands one row lower than a plain mirror would put it.
  assert.deepEqual(layout.nodes, [
    { templateId: 'furnance_1', position: { x: 4, z: 13 }, direction: 1, productIcon: 'item_iron_nugget' },
    { templateId: 'loader_1', position: { x: 0, z: 19 }, direction: 0 },
  ]);
  assert.deepEqual(layout.conveyors, []);
});

checks.check('a belt run becomes one conveyor per cell, corners included', () => {
  // Points list only the corners; the two cells between them must be filled in.
  const { layout } = officialToLayout(
    official([
      belt([
        { x: 2, z: 5 },
        { x: 5, z: 5 },
        { x: 5, z: 2 },
      ]),
    ]),
    buildings,
  );
  const cells = layout.conveyors.map(c => `${c.x},${c.z}:${c.dir}`);
  // Mirrored rows put the run at z = 19 - z, and the flow that pointed up now points down.
  assert.deepEqual(cells, ['2,14:0', '3,14:0', '4,14:0', '5,14:1', '5,15:1', '5,16:1', '5,17:1']);
  // The corner cell records where it came from so the renderer picks the corner sprite.
  assert.equal(layout.conveyors[3].fromDir, 0);
  assert.equal(layout.conveyors[1].fromDir, undefined);
  assert.ok(layout.conveyors.every(c => c.kind === 'item'));
});

checks.check('pipes keep their own kind and drop the height channel', () => {
  const { layout } = officialToLayout(
    official([
      pipe([
        { x: 1, y: 3, z: 1 },
        { x: 1, y: 3, z: 4 },
      ]),
    ]),
    buildings,
  );
  assert.deepEqual(
    layout.conveyors.map(c => `${c.x},${c.z}:${c.dir}:${c.kind}`),
    ['1,18:3:fluid', '1,17:3:fluid', '1,16:3:fluid', '1,15:3:fluid'],
  );
});

checks.check('a one-cell run takes its direction from the line convention', () => {
  // No `directionIn`/`directionOut`, so it falls back to the run's own rotation. A line's `direction.y`
  // of 0 means "flowing -x" (a device rotation would read it as 0 = +x); mirroring the row turns that
  // into +x, i.e. 3.
  const { layout } = officialToLayout(official([belt([{ x: 7, z: 7 }])]), buildings);
  assert.deepEqual(
    layout.conveyors.map(c => c.dir),
    [3],
  );
});

checks.check('unknown devices are reported, not fatal', () => {
  const { layout, warnings } = officialToLayout(
    official([device('furnance_1', 1, 1, 0), device('magic_thing_9', 5, 5, 0)]),
    buildings,
  );
  assert.equal(layout.nodes.length, 1);
  assert.ok(
    warnings.some(w => w.includes('magic_thing_9')),
    warnings.join('|'),
  );
});

checks.check('a device that does not fit the declared canvas is reported', () => {
  // Mirrored rows put an 8-deep bus at z = 4 - 0 - 8 = -4, i.e. above the declared canvas.
  const { layout, warnings } = officialToLayout(
    { index: 'EF01TEST', blueprint: { name: '溢出', xLen: 4, zLen: 4, nodes: [device('log_hongs_bus', 3, 0, 0)] } },
    buildings,
  );
  assert.deepEqual(layout.size, { x: 4, z: 4 });
  assert.equal(layout.nodes.length, 0);
  assert.ok(
    warnings.some(w => w.includes('已跳过')),
    warnings.join('|'),
  );
});

checks.check('imported layouts pass validation once stacking is tolerated', () => {
  const { layout } = officialToLayout(
    official([
      device('log_hongs_bus', 2, 2, 0),
      // A loader may stand inside the bus footprint: the game stacks them on purpose.
      device('loader_1', 3, 4, 0),
      // Two machines on the same cells are also in the game's data (they are separate layers there).
      device('furnance_1', 10, 10, 0),
      device('furnance_1', 11, 11, 0),
      belt([
        { x: 0, z: 0 },
        { x: 0, z: 3 },
      ]),
    ]),
    buildings,
  );
  assert.throws(() => validate(layout, buildings), /重叠/);
  // Bus-and-loader stacking is legal in this editor already; only the machine pair needs tolerance.
  const valid = validate(layout, buildings, { tolerateOverlap: true });
  assert.equal(valid.nodes.length, 4);
  assert.equal(valid.conveyors.length, 4);
  // Overlap tolerance must not excuse a device outside the canvas.
  const outside = structuredClone(layout);
  outside.size = { x: 3, z: 3 };
  assert.throws(() => validate(outside, buildings, { tolerateOverlap: true }), /超出蓝图边界/);
});

checks.check('line template ids are the two the game uses', () => {
  assert.deepEqual(Object.keys(LINE_TEMPLATES).sort(), ['grid_belt_01', 'log_pipe_01']);
  assert.equal(Object.values(LINE_TEMPLATES).toSorted().join(), 'fluid,item');
});

// ---------------------------------------------------------------- zip reader

/** Writes a stored-only (uncompressed) zip, enough to exercise the central-directory parser. */
function makeZip(files) {
  const encoder = new TextEncoder();
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt16LE(0, 8); // stored
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    locals.push(Buffer.concat([header, Buffer.from(nameBytes), Buffer.from(data)]));
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0, 8);
    entry.writeUInt16LE(0, 10); // stored
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([entry, Buffer.from(nameBytes)]));
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Blob([...locals, directory, eocd]);
}

await checks.checkAsync('zip entries are read back, directories and non-JSON skipped', async () => {
  const archive = makeZip([
    ['out-blueprints/', ''],
    ['out-blueprints/EF01AAA.json', '{"index":"EF01AAA"}'],
    ['out-blueprints/nested/EF01BBB.json', '{"index":"EF01BBB"}'],
    ['out-blueprints/readme.txt', 'ignored'],
  ]);
  const entries = await readZipEntries(archive);
  assert.deepEqual(entries.map(entry => entry.name).sort(), ['EF01AAA.json', 'EF01BBB.json']);
  assert.equal(await entries[0].text(), '{"index":"EF01AAA"}');
});

await checks.checkAsync('deflated entries inflate', async () => {
  // Rebuild the same archive with deflate-raw, the method the real exports use.
  const raw = new TextEncoder().encode('{"index":"EF01CCC"}');
  const compressed = new Uint8Array(
    await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer(),
  );
  const nameBytes = new TextEncoder().encode('EF01CCC.json');
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(8, 8); // deflate
  header.writeUInt32LE(compressed.length, 18);
  header.writeUInt32LE(raw.length, 22);
  header.writeUInt16LE(nameBytes.length, 26);
  const local = Buffer.concat([header, Buffer.from(nameBytes), Buffer.from(compressed)]);
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt16LE(20, 4);
  entry.writeUInt16LE(20, 6);
  entry.writeUInt16LE(8, 10);
  entry.writeUInt32LE(compressed.length, 20);
  entry.writeUInt32LE(raw.length, 24);
  entry.writeUInt16LE(nameBytes.length, 28);
  entry.writeUInt32LE(0, 42);
  const central = Buffer.concat([entry, Buffer.from(nameBytes)]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(local.length, 16);
  const entries = await readZipEntries(new Blob([local, central, eocd]));
  assert.equal(entries.length, 1);
  assert.equal(await entries[0].text(), '{"index":"EF01CCC"}');
});

checks.check('footprint of an imported device matches its rotation', () => {
  const { layout } = officialToLayout(official([device('loader_1', 2, 2, 90)]), buildings);
  const f = footprint(layout.nodes[0], buildings);
  assert.deepEqual([f.w, f.d], [1, 3]);
});

report('official-import', checks);
