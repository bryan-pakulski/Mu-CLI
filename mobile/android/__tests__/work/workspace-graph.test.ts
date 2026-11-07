// Workspace flow graph and churn heatmap maths (src/screens/workspace/graph.ts).
import { buildTree, heat, layoutGraph, nodeAt, segPath, squarify } from '../../src/screens/workspace/graph';

// main A-B-D-M with feature C merged at M (newest first, topo order).
const BRANCHED = [
  { sha: 'M', parents: ['D', 'C'] },
  { sha: 'D', parents: ['B'] },
  { sha: 'C', parents: ['B'] },
  { sha: 'B', parents: ['A'] },
  { sha: 'A', parents: [] },
];

it('puts a merged branch on its own lane and joins it back at the fork', () => {
  const { rows, width } = layoutGraph(BRANCHED);
  expect(width).toBe(2);
  expect(rows.map(r => [r.sha, r.lane])).toEqual([['M', 0], ['D', 0], ['C', 1], ['B', 0], ['A', 0]]);
  expect(rows[0].merge).toBe(true);
  // B joins lane 1 back into lane 0 from above.
  expect(rows[3].segs.some(s => s.half === 'top' && s.from === 1 && s.to === 0)).toBe(true);
  // The root commit has nothing below it.
  expect(rows[4].segs.some(s => s.half === 'bottom')).toBe(false);
});

it('keeps a straight history on one lane', () => {
  const { rows, width } = layoutGraph([{ sha: 'b', parents: ['a'] }, { sha: 'a', parents: [] }]);
  expect(width).toBe(1);
  expect(rows.every(r => r.lane === 0)).toBe(true);
});

it('draws straight segments as lines and lane changes as curves', () => {
  expect(segPath({ from: 0, to: 0, half: 'top', colour: 0 }, 12, 28)).toBe('M6 0V14');
  expect(segPath({ from: 1, to: 0, half: 'top', colour: 0 }, 12, 28)).toMatch(/^M18 0C/);
});

const FILES = [
  { path: 'src/a.py', commits: 7, added: 10, deleted: 5, churn: 15, authors: 1, last: '' },
  { path: 'src/b/c.py', commits: 2, added: 3, deleted: 1, churn: 4, authors: 1, last: '' },
  { path: 'README.md', commits: 1, added: 1, deleted: 0, churn: 1, authors: 1, last: '' },
];

it('folders sum their churn and keep their hottest commit count', () => {
  const tree = buildTree(FILES);
  expect(tree.churn).toBe(20);
  expect(tree.children!.map(n => [n.name, n.churn, n.commits])).toEqual([['src', 19, 7], ['README.md', 1, 1]]);
  expect(nodeAt(tree, 'src/b').children!.map(n => n.path)).toEqual(['src/b/c.py']);
  expect(nodeAt(tree, 'nope')).toBe(tree);
});

it('squarify fills the box with areas proportional to the values', () => {
  const tiles = squarify([{ value: 6 }, { value: 3 }, { value: 1 }], 0, 0, 100, 100);
  const area = tiles.reduce((a, t) => a + t.w * t.h, 0);
  expect(area).toBeCloseTo(10000);
  expect(tiles[0].w * tiles[0].h).toBeCloseTo(6000);
  expect(squarify([{ value: 0 }], 0, 0, 100, 100)).toEqual([]);
});

it('heat is a log-scaled 0..5 bucket', () => {
  expect([heat(0, 10), heat(1, 100), heat(100, 100)]).toEqual([0, 1, 5]);
});
