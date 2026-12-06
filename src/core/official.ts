/**
 * Import support for the game's own blueprint JSON.
 *
 * The official blueprint site and the in-game share-code flow hand out a document shaped like
 * `{ index, blueprint: { name, xLen, zLen, nodes: [...] } }`, which differs from this editor's layout
 * model in three ways:
 *
 * - the canvas size is `xLen` / `zLen`, not `size: { x, z }`;
 * - rotation is a Unity euler angle, `direction: { y }` in degrees (0 / 90 / 180 / 270);
 * - belts and pipes are **one node per run** carrying a `points` path, not one entry per cell.
 *
 * `points` are sparse: an omitted `x` or `z` repeats the previous point's coordinate, and a run may
 * skip straight past intermediate cells (only its corners are listed).
 *
 * Device ports (`coms`), recipes and the share-code metadata are not part of this editor's model, so
 * they are dropped: the import reproduces the layout, not the machine configuration inside it.
 */
import { dims } from './geometry';
import { MAX_SIZE } from './validate';
import type { BlueprintNode, BuildingIndex, Conveyor, Direction, Layout, PortKind } from './types';

/** Template ids the game uses for a line run, and the kind of line each one is. */
export const LINE_TEMPLATES: Readonly<Record<string, PortKind>> = {
  grid_belt_01: 'item',
  log_pipe_01: 'fluid',
};

/** How many distinct problems the import reports before it stops listing them. */
const WARNING_LIMIT = 8;

export interface OfficialImport {
  layout: Layout;
  /** Non-fatal problems, already localized, meant for the status bar. */
  warnings: string[];
  /** Share code (`index` of the wrapper), when the file carries one. */
  code?: string;
}

/** True when a device or line cell can live inside a canvas the editor can represent. */
function fits(px: number, pz: number, w: number, d: number): boolean {
  return px >= 0 && pz >= 0 && px + w <= MAX_SIZE && pz + d <= MAX_SIZE;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * True when the parsed JSON is an official blueprint document rather than one of this editor's
 * layouts. Only the shape is checked; `officialToLayout` does the real validation.
 */
export function isOfficialBlueprint(input: unknown): boolean {
  if (!isRecord(input) || !isRecord(input.blueprint)) return false;
  const blueprint = input.blueprint;
  return Array.isArray(blueprint.nodes) && (blueprint.xLen != null || blueprint.zLen != null);
}

/**
 * Quarter turns added to the game's euler angle.
 *
 * The game stores a Unity `y` rotation; this editor stores 0/1/2/3 quarter turns where index 0 is the
 * device's own artwork. The game's `y = 0` is that same artwork, so the two agree and the shift is 0 —
 * if an imported blueprint ever looks rotated, this single constant is what flips it.
 */
const DIRECTION_SHIFT = 0;

/** Unity euler `{ y }` degrees clockwise → this editor's 0/1/2/3 quarter turns. */
export function officialDirection(node: Record<string, unknown>): Direction {
  const direction = node.direction;
  const y = isRecord(direction) && typeof direction.y === 'number' ? direction.y : 0;
  const turns = Math.round(y / 90) + DIRECTION_SHIFT;
  return (((turns % 4) + 4) % 4) as Direction;
}

/**
 * Expands a `points` list into absolute cells, filling in the coordinates the document omits.
 *
 * The file is protobuf JSON, which drops fields equal to their zero value — the same reason a device
 * at the origin has `position: {}` and one at x = 20 has `position: { x: 20 }`. A point that lists
 * only `z` therefore sits at **x = 0**, not at the previous point's x: "repeat the previous value"
 * pulls every such run that few cells short of the canvas edge, exactly where the game's pipes and
 * belts touch the border. The `y` channel is the pipe's height and is ignored here.
 */
export function officialPoints(points: unknown): Array<{ x: number; z: number }> {
  if (!Array.isArray(points)) return [];
  const cells: Array<{ x: number; z: number }> = [];
  for (const point of points) {
    if (!isRecord(point)) continue;
    cells.push({
      x: Number.isInteger(point.x) ? (point.x as number) : 0,
      z: Number.isInteger(point.z) ? (point.z as number) : 0,
    });
  }
  return cells;
}

/** A line's flow direction is a grid vector: mirroring the rows swaps +z and -z. */
function mirrorDirection(direction: Direction): Direction {
  return ((4 - direction) % 4) as Direction;
}

/**
 * The euler angle a belt or pipe stores is **not** the device rotation.
 *
 * A device's `direction.y` is its own quarter turn, but a line stores the direction it flows and the
 * two conventions differ by one step: `y = 90` means "flowing +x" (this editor's 0), so the mapping is
 * `1 - y/90`. Reading it like a device rotation turns every run a quarter turn off, which is what made
 * belts meet their devices pointing the wrong way.
 */
function lineDirection(node: { direction?: unknown }): Direction {
  const turns = Math.round(officialDirection(node) / 1);
  return ((((1 - turns) % 4) + 4) % 4) as Direction;
}

/** Unit step from one cell to the next, or null when they are not orthogonally adjacent. */
function step(from: { x: number; z: number }, to: { x: number; z: number }): Direction | null {
  const dx = Math.sign(to.x - from.x);
  const dz = Math.sign(to.z - from.z);
  if (dx && dz) return null;
  if (!dx && !dz) return null;
  if (dx) return (dx > 0 ? 0 : 2) as Direction;
  return (dz > 0 ? 1 : 3) as Direction;
}

/** Every cell the run occupies, in travel order, corners included but intermediate cells filled in. */
function runCells(points: unknown): { cells: Array<{ x: number; z: number }>; broken: boolean } {
  const anchors = officialPoints(points);
  if (anchors.length < 2) return { cells: anchors, broken: false };
  const cells = [anchors[0]!];
  for (let i = 1; i < anchors.length; i += 1) {
    const from = anchors[i - 1]!;
    const to = anchors[i]!;
    // Repeated anchors (a point that only restates the previous one) carry no movement.
    if (from.x === to.x && from.z === to.z) continue;
    const direction = step(from, to);
    if (direction === null) return { cells: [], broken: true };
    const length = Math.abs(to.x - from.x) + Math.abs(to.z - from.z);
    const [dx, dz] = (
      [
        [1, 0],
        [0, 1],
        [-1, 0],
        [0, -1],
      ] as ReadonlyArray<readonly [number, number]>
    )[direction]!;
    for (let n = 1; n <= length; n += 1) cells.push({ x: from.x + dx * n, z: from.z + dz * n });
  }
  return { cells, broken: false };
}

/**
 * Converts one official blueprint document into a layout this editor can open.
 *
 * Unknown template ids are reported and skipped rather than aborting the import: a newer game build
 * may place devices this editor's baked data does not know yet, and the rest of the blueprint is
 * still useful.
 *
 * @throws Error with a user-facing Chinese message when the document is not usable at all.
 */
export function officialToLayout(input: unknown, buildings: BuildingIndex): OfficialImport {
  if (!isOfficialBlueprint(input)) throw Error('不是官方蓝图 JSON');
  const wrapper = input as Record<string, unknown>;
  const blueprint = wrapper.blueprint as Record<string, unknown>;

  const x = Number(blueprint.xLen);
  const z = Number(blueprint.zLen);
  if (!Number.isInteger(x) || !Number.isInteger(z) || x < 1 || z < 1) throw Error('官方蓝图的尺寸无效');
  if (x > MAX_SIZE || z > MAX_SIZE) throw Error(`官方蓝图尺寸 ${x}×${z} 超出编辑器上限 ${MAX_SIZE} 格`);

  const name = typeof blueprint.name === 'string' && blueprint.name.trim() ? blueprint.name.trim() : '官方蓝图';
  const nodes: BlueprintNode[] = [];
  const conveyors = new Map<string, Conveyor>();
  const warnings: string[] = [];
  const unknown = new Set<string>();
  let brokenRuns = 0;
  let dropped = 0;
  // The game's own canvas is sometimes smaller than the devices it holds (a machine overhanging the
  // edge), so the imported canvas grows to whatever the devices need instead of dropping them.
  let width = x;
  let depth = z;

  const warn = (message: string) => {
    if (warnings.length < WARNING_LIMIT) warnings.push(message);
  };

  for (const raw of blueprint.nodes as unknown[]) {
    if (!isRecord(raw) || typeof raw.templateId !== 'string') continue;
    const templateId = raw.templateId;
    const lineKind = LINE_TEMPLATES[templateId];
    if (lineKind) {
      const { cells, broken } = runCells(raw.points);
      if (broken) {
        brokenRuns += 1;
        continue;
      }
      // Every cell of a run carries two directions: where the belt enters and where it leaves. Interior
      // cells get both from the path, but the first and last cell each have only one neighbour — their
      // other side is the run's declared `directionIn` / `directionOut`. Without those the run is drawn
      // as if it ended straight, which is exactly where it meets a device: the belt then stops pointing
      // the wrong way and the port decoration is lost.
      const fallback = lineDirection(raw);
      const declaredIn = lineDirection({ direction: raw.directionIn });
      const declaredOut = lineDirection({ direction: raw.directionOut });
      const hasIn = isRecord(raw.directionIn) && Object.keys(raw.directionIn).length > 0;
      const hasOut = isRecord(raw.directionOut) && Object.keys(raw.directionOut).length > 0;
      for (let i = 0; i < cells.length; i += 1) {
        const cell = cells[i]!;
        if (!fits(cell.x, cell.z, 1, 1)) {
          dropped += 1;
          continue;
        }
        width = Math.max(width, cell.x + 1);
        depth = Math.max(depth, cell.z + 1);
        const last = i === cells.length - 1;
        const outgoing = last ? null : step(cell, cells[i + 1]!);
        const incoming = i > 0 ? step(cells[i - 1]!, cell) : null;
        const out = outgoing === null ? null : mirrorDirection(outgoing);
        const into = incoming === null ? null : mirrorDirection(incoming);
        const direction = last
          ? hasOut
            ? mirrorDirection(declaredOut)
            : (into ?? mirrorDirection(fallback))
          : (out ?? mirrorDirection(fallback));
        // A reversal would be a one-cell U-turn, which the editor rejects; keep the cell straight.
        const from = into ?? (i === 0 && hasIn ? mirrorDirection(declaredIn) : null);
        const belt: Conveyor = { x: cell.x, z: z - 1 - cell.z, kind: lineKind, dir: direction };
        if (from !== null && from !== direction && (from + 2) % 4 !== direction) {
          belt.fromDir = from;
        }
        const key = `${lineKind}:${cell.x},${belt.z}`;
        if (!conveyors.has(key)) conveyors.set(key, belt);
      }
      continue;
    }
    if (!Object.hasOwn(buildings, templateId)) {
      unknown.add(templateId);
      continue;
    }
    const position = isRecord(raw.position) ? raw.position : {};
    const px = Number(position.x ?? 0);
    const pz = Number(position.z ?? 0);
    if (!Number.isInteger(px) || !Number.isInteger(pz)) {
      warn(`设备 ${templateId} 的坐标不是整数，已跳过`);
      continue;
    }
    const direction = officialDirection(raw);
    const extent = dims(buildings[templateId]!, direction);
    // The document names a corner of the device, and rotating the device walks that corner around its
    // footprint: top-left, then bottom-left, bottom-right, top-right. Rows are mirrored as well, so
    // the corner lands on the opposite side of the row.
    const cornerX = direction >= 2 ? -(extent.w - 1) : 0;
    const cornerZ = direction === 1 || direction === 2 ? extent.d - 1 : 0;
    const pxTop = px + cornerX;
    const pzTop = z - pz - extent.d + cornerZ;
    if (!fits(pxTop, pzTop, extent.w, extent.d)) {
      dropped += 1;
      continue;
    }
    width = Math.max(width, pxTop + extent.w);
    depth = Math.max(depth, pzTop + extent.d);
    const node: BlueprintNode = { templateId, position: { x: pxTop, z: pzTop }, direction };
    if (typeof raw.productIcon === 'string' && raw.productIcon) node.productIcon = raw.productIcon;
    nodes.push(node);
  }

  if (unknown.size) warn(`未知设备 ${unknown.size} 种：${[...unknown].slice(0, 5).join('、')}（已跳过）`);
  if (brokenRuns) warn(`${brokenRuns} 条线路的路径不是直角折线，已跳过`);
  if (dropped) warn(`${dropped} 个设备或线路格超出编辑器上限 ${MAX_SIZE} 格，已跳过`);
  if (width > x || depth > z) warn(`画布已从 ${x}×${z} 扩展到 ${width}×${depth} 以容纳边界上的设备`);

  const layout: Layout = {
    schemaVersion: 2,
    name: name.slice(0, 120),
    size: { x: width, z: depth },
    nodes,
    conveyors: [...conveyors.values()],
  };
  const code = typeof wrapper.index === 'string' ? wrapper.index : undefined;
  return code ? { layout, warnings, code } : { layout, warnings };
}
