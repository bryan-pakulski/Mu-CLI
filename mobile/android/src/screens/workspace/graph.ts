// Flow graph and churn heatmap maths for the Workspace screen. Mirrors the web helpers in
// mu/gui/static/js/workspace.js (layoutGraph, buildTree, nodeAt, squarify, heat).

export const LANE_COLOURS = 7;

export type GraphCommit = { sha: string; parents?: string[] };
export type GraphSeg = { from: number; to: number; half: 'top' | 'bottom'; colour: number };
export type GraphRow = { sha: string; lane: number; colour: number; segs: GraphSeg[]; merge: boolean };

/** Lay commits (newest first, topological order) into lanes; each row says how to draw itself. */
export function layoutGraph(commits: GraphCommit[]): { rows: GraphRow[]; width: number } {
  const lanes: Array<string | null> = [];
  const colours: number[] = [];
  let nextColour = 0;
  const rows: GraphRow[] = [];
  let width = 0;
  const take = () => { const c = nextColour; nextColour = (nextColour + 1) % LANE_COLOURS; return c; };
  const free = () => {
    let k = lanes.indexOf(null);
    if (k === -1) { k = lanes.length; lanes.push(null); }
    return k;
  };
  for (const c of commits) {
    const segs: GraphSeg[] = [];
    let lane = lanes.indexOf(c.sha);
    if (lane === -1) { lane = free(); colours[lane] = take(); }
    const colour = colours[lane];
    // Top half: every live lane continues; lanes waiting for this commit join it.
    lanes.forEach((sha, i) => {
      if (sha === null) return;
      segs.push({ from: i, to: sha === c.sha ? lane : i, half: 'top', colour: colours[i] });
    });
    lanes.forEach((sha, i) => { if (sha === c.sha && i !== lane) lanes[i] = null; });
    const parents = c.parents || [];
    lanes[lane] = parents[0] || null;
    for (const p of parents.slice(1)) {
      let k = lanes.indexOf(p);
      if (k === -1) { k = free(); lanes[k] = p; colours[k] = take(); }
      segs.push({ from: lane, to: k, half: 'bottom', colour: colours[k] });
    }
    // Bottom half: live lanes continue down (the node's own lane only if it has a parent).
    lanes.forEach((sha, i) => {
      if (sha === null) return;
      if (i === lane || !segs.some(s => s.half === 'bottom' && s.to === i)) {
        segs.push({ from: i, to: i, half: 'bottom', colour: colours[i] });
      }
    });
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    width = Math.max(width, lane + 1, ...segs.map(s => Math.max(s.from, s.to) + 1));
    rows.push({ sha: c.sha, lane, colour, segs, merge: parents.length > 1 });
  }
  return { rows, width };
}

/** SVG path data for one segment of a row `height` tall with lanes `step` apart. */
export function segPath(s: GraphSeg, step: number, height: number): string {
  const x = (i: number) => step / 2 + i * step;
  const mid = height / 2;
  const [y1, y2] = s.half === 'top' ? [0, mid] : [mid, height];
  const x1 = x(s.from), x2 = x(s.to);
  if (x1 === x2) return `M${x1} ${y1}V${y2}`;
  const ym = (y1 + y2) / 2;
  return `M${x1} ${y1}C${x1} ${ym} ${x2} ${ym} ${x2} ${y2}`;
}

export type ChurnFile = { path: string; commits: number; added: number; deleted: number; churn: number; authors: number; last: string };
export type HotNode = {
  name: string; path: string; isDir: boolean; churn: number; commits: number; files: number;
  children?: HotNode[]; file?: ChurnFile;
};

/** Files → a folder tree; folders sum churn and keep their hottest commit count. */
export function buildTree(files: ChurnFile[]): HotNode {
  const root: HotNode = { name: '', path: '', isDir: true, churn: 0, commits: 0, files: 0, children: [] };
  for (const f of files) {
    const parts = f.path.split('/');
    let node = root;
    node.churn += f.churn; node.commits = Math.max(node.commits, f.commits); node.files += 1;
    parts.forEach((name, i) => {
      const path = parts.slice(0, i + 1).join('/');
      const leaf = i === parts.length - 1;
      let child = node.children!.find(n => n.name === name);
      if (!child) {
        child = leaf
          ? { name, path, isDir: false, churn: f.churn, commits: f.commits, files: 1, file: f }
          : { name, path, isDir: true, churn: 0, commits: 0, files: 0, children: [] };
        node.children!.push(child);
      }
      if (!leaf) { child.churn += f.churn; child.commits = Math.max(child.commits, f.commits); child.files += 1; }
      node = child;
    });
  }
  const sort = (n: HotNode) => {
    if (!n.children) return;
    n.children.sort((a, b) => b.churn - a.churn || a.name.localeCompare(b.name));
    n.children.forEach(sort);
  };
  sort(root);
  return root;
}

/** The folder at `path` (falls back to the root when it no longer exists). */
export function nodeAt(tree: HotNode, path: string): HotNode {
  if (!path) return tree;
  let node: HotNode | undefined = tree;
  for (const name of path.split('/')) {
    node = node?.children?.find(n => n.name === name);
    if (!node) return tree;
  }
  return node;
}

export type Rect = { x: number; y: number; w: number; h: number };

/** Squarified treemap: items (value > 0, sorted desc) → rects inside (x, y, w, h). */
export function squarify<T extends { value: number }>(items: T[], x: number, y: number, w: number, h: number): Array<T & Rect> {
  const out: Array<T & Rect> = [];
  const list = items.filter(i => i.value > 0);
  const total = list.reduce((a, i) => a + i.value, 0);
  if (!total || w <= 0 || h <= 0) return out;
  const scale = (w * h) / total;
  let rest = list.map(item => ({ item, area: item.value * scale }));
  const worst = (row: typeof rest, side: number) => {
    const sum = row.reduce((a, r) => a + r.area, 0);
    const max = Math.max(...row.map(r => r.area)), min = Math.min(...row.map(r => r.area));
    return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));
  };
  while (rest.length) {
    const side = Math.min(w, h);
    const row = [rest[0]];
    let i = 1;
    while (i < rest.length && worst(row.concat(rest[i]), side) <= worst(row, side)) { row.push(rest[i]); i += 1; }
    rest = rest.slice(i);
    const sum = row.reduce((a, r) => a + r.area, 0);
    if (w >= h) {
      const cw = sum / h; let cy = y;
      for (const r of row) { const ch = r.area / cw; out.push({ ...r.item, x, y: cy, w: cw, h: ch }); cy += ch; }
      x += cw; w -= cw;
    } else {
      const ch = sum / w; let cx = x;
      for (const r of row) { const cw = r.area / ch; out.push({ ...r.item, x: cx, y, w: cw, h: ch }); cx += cw; }
      y += ch; h -= ch;
    }
  }
  return out;
}

/** Heat bucket 0..5 on a log scale (one hot file must not flatten the rest). */
export function heat(value: number, max: number): number {
  if (!(value > 0) || !(max > 0)) return 0;
  return Math.min(5, Math.max(1, Math.ceil((5 * Math.log1p(value)) / Math.log1p(max))));
}
