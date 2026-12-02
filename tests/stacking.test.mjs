import { registerNativeTs } from './native-ts.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

registerNativeTs();
const core = await import('../src/core/index.ts');
const { paintScene } = await import('../src/render/paintScene.ts');
const table = JSON.parse(readFileSync(new URL('../data/tables/FactoryBuildingTable.json', import.meta.url)));
const admissions = ['log_conditioner', 'log_pipe_conditioner'];
const warehouses = ['loader_1', 'unloader_1'];
const floors = ['log_hongs_bus', 'log_hongs_bus_source'];
const ids = [...admissions, ...warehouses, ...floors, 'ordinary_machine', 'other_logistic'];
const buildings = Object.fromEntries(
  [...new Set([...Object.keys(table), ...ids])].map(id => [
    id,
    {
      id,
      w: table[id]?.range.width ?? 1,
      d: table[id]?.range.depth ?? 1,
      logistic: admissions.includes(id) || id === 'other_logistic',
      ports: [],
      faces: Array(4).fill(id),
      normalFaces: Array(4).fill(id),
      symbol: null,
    },
  ]),
);
// A real rectangular warehouse footprint, with one visible item interface on the right edge.
for (const id of warehouses)
  buildings[id].ports = [
    {
      id: 'out',
      x: 2,
      z: 0,
      dir: 0,
      input: id === 'loader_1',
      pipe: false,
    },
  ];
const node = (templateId, direction = 0, x = 4, z = 4) => ({ templateId, direction, position: { x, z } });
const layout = (nodes = []) => ({ name: 'stacking regression', size: { x: 50, z: 50 }, nodes, conveyors: [] });
let passed = 0;
function check(fn) {
  fn();
  passed++;
}

for (const admission of admissions)
  for (const warehouse of warehouses) {
    for (let direction = 0; direction < 4; direction++)
      for (let offset = 0; offset < 3; offset++) {
        const base = node(warehouse, direction);
        const overlay = node(
          admission,
          (direction + 1) % 4,
          4 + (direction % 2 ? 0 : offset),
          4 + (direction % 2 ? offset : 0),
        );
        for (const nodes of [
          [base, overlay],
          [overlay, base],
        ])
          check(() => {
            assert.equal(core.placementError(layout([nodes[0]]), buildings, nodes[1]), '');
            const imported = core.validate(JSON.parse(JSON.stringify(layout(nodes))), buildings);
            assert.equal(imported.nodes.length, 2);
            assert.equal(core.hit(nodes, buildings, overlay.position.x, overlay.position.z), nodes.indexOf(overlay));
            const fragment = core.copyFragment(layout([nodes[1]]), buildings);
            const pasted = core.mergeFragment(layout([nodes[0]]), fragment, nodes[1].position, buildings);
            assert.equal(pasted.nodes.length, 2);
          });
        check(() => {
          let fragment = core.copyFragment(layout([base, overlay]), buildings);
          for (let turn = 0; turn < 4; turn++) {
            fragment = core.rotateFragment(fragment, buildings);
            const pasted = core.mergeFragment(layout(), fragment, { x: 15, z: 15 }, buildings);
            assert.equal(pasted.nodes.length, 2);
            assert.equal(core.hit(pasted.nodes, buildings, pasted.nodes[1].position.x, pasted.nodes[1].position.z), 1);
          }
        });
        for (const nodes of [
          [base, overlay],
          [overlay, base],
        ])
          check(() => {
            const port = core.worldPorts(base, buildings)[0];
            const endpoint = core.routeEndpoint(layout(nodes), buildings, overlay.position, 'item', true);
            assert.deepEqual({ x: endpoint.x, z: endpoint.z }, { x: port.outX, z: port.outZ });
            assert.equal(endpoint.port.id, 'out');
            assert.throws(
              () => core.routeEndpoint(layout(nodes), buildings, overlay.position, 'fluid', true),
              /没有可见的流体接口/,
            );
            const result = core.connectedRoute(layout(nodes), buildings, overlay.position, { x: 20, z: 20 }, 'item');
            assert.ok(result.path.length > 1);
            assert.ok(result.path.every(p => !core.buildingCells(layout(nodes), buildings).has(core.key(p.x, p.z))));
          });
      }
  }

for (const floor of floors)
  for (const warehouse of warehouses)
    for (const admission of admissions) {
      const stack = [node(floor), node(warehouse), node(admission)];
      // All six node orders must validate, paint and hit consistently.
      for (const order of [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
      ])
        check(() => {
          const nodes = order.map(i => stack[i]);
          const data = core.validate(layout(nodes), buildings);
          assert.equal(core.hit(data.nodes, buildings, 4, 4), order.indexOf(2));
          const drawn = [];
          const c = {
            globalAlpha: 1,
            save() {},
            restore() {},
            drawImage(image) {
              drawn.push(image.id);
            },
          };
          const assets = {
            get(id) {
              return id ? { id } : null;
            },
          };
          const paint = { buildings, assets, products: {}, sprites: {}, statusLayers: {}, spriteBorders: {} };
          paintScene(c, data, paint, { s: 32, ox: 0, oy: 0 });
          assert.deepEqual(drawn, [floor, warehouse, admission]);
          drawn.length = 0;
          paintScene(c, data, paint, { s: 128, ox: 0, oy: 0 }, { dimIndex: order.indexOf(2) });
          assert.deepEqual(drawn, [floor, warehouse, admission]);
        });
    }

// Every admission can overlay any different game template, in either placement order. Exercise
// each orientation at the far footprint cell so larger and rotated hosts cannot pass by accident.
for (const admission of admissions)
  for (const hostId of Object.keys(buildings).filter(id => id !== admission))
    for (let direction = 0; direction < 4; direction++)
      for (const reverse of [false, true])
        check(() => {
          const base = node(hostId, direction);
          const extent = core.dims(buildings[hostId], direction);
          const overlay = node(admission, (direction + 1) % 4, 4 + extent.w - 1, 4 + extent.d - 1);
          const nodes = reverse ? [overlay, base] : [base, overlay];
          const original = layout([nodes[0]]);
          assert.equal(core.placementError(original, buildings, nodes[1]), '');
          assert.equal(core.validate(JSON.parse(JSON.stringify(layout(nodes))), buildings).nodes.length, 2);
          const fragment = core.copyFragment(layout([nodes[1]]), buildings);
          assert.equal(core.mergeFragment(original, fragment, nodes[1].position, buildings).nodes.length, 2);
          const moving = layout([nodes[0], node(nodes[1].templateId, nodes[1].direction, 30, 30)]);
          assert.equal(core.placementError(moving, buildings, nodes[1], 1), '');
          const picked = core.hit(nodes, buildings, overlay.position.x, overlay.position.z);
          assert.equal(nodes[picked], core.isAdmission(hostId) ? nodes.at(-1) : overlay);
          const drawn = [];
          const alphaStack = [];
          const c = {
            globalAlpha: 1,
            save() {
              alphaStack.push(this.globalAlpha);
            },
            restore() {
              this.globalAlpha = alphaStack.pop();
            },
            drawImage(image) {
              drawn.push({ id: image.id, alpha: this.globalAlpha });
            },
          };
          const assets = {
            get(id) {
              return id ? { id } : null;
            },
          };
          const paint = { buildings, assets, products: {}, sprites: {}, statusLayers: {}, spriteBorders: {} };
          const expectedOrder = core.isAdmission(hostId) ? nodes.map(n => n.templateId) : [hostId, admission];
          paintScene(c, layout(nodes), paint, { s: 32, ox: 0, oy: 0 });
          assert.deepEqual(
            drawn.map(d => d.id),
            expectedOrder,
          );
          assert.ok(drawn.every(d => d.alpha === 1));
          drawn.length = 0;
          paintScene(c, layout(nodes), paint, { s: 128, ox: 0, oy: 0 }, { dimIndex: nodes.indexOf(overlay) });
          assert.deepEqual(
            drawn.map(d => d.id),
            expectedOrder,
          );
          assert.equal(drawn.find(d => d.id === admission).alpha, 0.25);
          assert.equal(drawn.find(d => d.id === hostId).alpha, 1);
        });

// The admission exception must not hide an ordinary-device conflict already present in a stack.
for (const admission of admissions)
  check(() => {
    const original = layout([node('ordinary_machine'), node(admission)]);
    assert.throws(() => core.validate(layout([...original.nodes, node('ordinary_machine')]), buildings), /重叠/);
    assert.match(core.placementError(layout(), buildings, node(admission, 0, -1, 4)), /边界/);
    assert.match(core.placementError(layout(), buildings, node(admission, 0, 50, 4)), /边界/);
  });

// Every forbidden pair is exercised in both placement/import orders, and through paste.
const forbidden = [
  ...admissions.map(id => [id, id]),
  ...warehouses.flatMap(a => warehouses.map(b => [a, b])),
  ...ids.filter(id => !admissions.includes(id)).map(id => ['ordinary_machine', id]),
  ...warehouses.map(id => ['other_logistic', id]),
  ...floors.flatMap(a => floors.map(b => [a, b])),
];
for (const [a, b] of forbidden)
  for (const pair of [
    [a, b],
    [b, a],
  ])
    check(() => {
      const [first, second] = pair.map(id => node(id));
      const original = layout([first]);
      const snapshot = JSON.stringify(original);
      assert.match(core.placementError(original, buildings, second), /重叠/);
      assert.throws(() => core.validate(layout([first, second]), buildings), /重叠/);
      assert.throws(
        () => core.mergeFragment(original, core.copyFragment(layout([second]), buildings), second.position, buildings),
        /重叠/,
      );
      assert.equal(JSON.stringify(original), snapshot);
    });
for (const extra of [...admissions, ...warehouses, 'other_logistic', 'ordinary_machine'])
  check(() => {
    const stacked = layout([node(floors[0]), node(warehouses[0]), node(admissions[0]), node(extra)]);
    if (extra === admissions[1]) assert.equal(core.validate(stacked, buildings).nodes.length, 4);
    else assert.throws(() => core.validate(stacked, buildings), /重叠/);
  });
for (const floor of floors)
  check(() => {
    core.validate(layout([node(floor), node('other_logistic')]), buildings);
  });
check(() => {
  assert.equal(core.hit([], buildings, 4, 4), -1);
  const only = node(admissions[0]);
  assert.deepEqual(core.routeEndpoint(layout([only]), buildings, only.position, 'item', true), only.position);
  assert.match(core.placementError(layout(), buildings, node(warehouses[0], 0, 49, 49)), /边界/);
});
console.log(JSON.stringify({ suite: 'admission-stacking', passed, failed: 0 }));
