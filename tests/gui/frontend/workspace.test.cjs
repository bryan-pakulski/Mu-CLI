// Workspace view helpers (mu/gui/static/js/workspace.js → window.MuWorkspace).
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const vm = require('node:vm');

// Values built in the vm realm carry its prototypes; compare plain copies.
const plain = value => JSON.parse(JSON.stringify(value));

function load() {
    const ctx = { globalThis: {} };
    ctx.globalThis = ctx;
    vm.runInNewContext(readFileSync(resolve(__dirname, '../../../mu/gui/static/js/workspace.js'), 'utf8'), ctx);
    return ctx.MuWorkspace;
}

const DIFF = [
    'diff --git a/app.py b/app.py',
    'index 1..2 100644',
    '--- a/app.py',
    '+++ b/app.py',
    '@@ -1 +1,2 @@',
    '-print(1)',
    '+print(2)',
    '+print(3)',
    ' keep',
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    '+hello',
].join('\n');

test('splitDiff gives each file its own chunk with +/- counts', () => {
    const W = load();
    const files = W.splitDiff(DIFF);
    assert.deepEqual(plain(files.map(f => [f.path, f.add, f.del])), [['app.py', 2, 1], ['new.txt', 1, 0]]);
    assert.ok(files[0].text.startsWith('diff --git a/app.py b/app.py\n'));
    assert.ok(files[0].text.includes('+print(3)') && !files[0].text.includes('new.txt'));
    assert.ok(files[1].text.includes('+hello') && !files[1].text.includes('app.py'));
    assert.deepEqual(plain(W.splitDiff('')), []);
});

test('languageFor maps extensions and well-known names, and falls back to plain text', () => {
    const W = load();
    assert.equal(W.languageFor('/w/mu/app.py'), 'python');
    assert.equal(W.languageFor('src/App.TSX'), 'typescript');
    assert.equal(W.languageFor('static/css/wash/panels.css'), 'css');
    assert.equal(W.languageFor('templates/index.html'), 'xml');
    assert.equal(W.languageFor('Makefile'), 'makefile');
    assert.equal(W.languageFor('notes.unknownext'), 'plaintext');
    assert.equal(W.languageFor('LICENSE'), 'plaintext');
    assert.equal(W.languageLabel('python'), 'Python');
});

test('highlightCode uses hljs when it knows the language and escapes everything else', () => {
    const W = load();
    const calls = [];
    const hljs = {
        getLanguage: lang => lang === 'python',
        highlight: (text, opts) => { calls.push(opts.language); return { value: '<span class="hljs-keyword">def</span>' }; },
    };
    assert.equal(W.highlightCode('def f(): pass', 'python', hljs), '<span class="hljs-keyword">def</span>');
    assert.deepEqual(calls, ['python']);
    // Unknown language, plain text, no hljs, or a huge file: escaped text, never raw markup.
    assert.equal(W.highlightCode('<b>&</b>', 'cobol', hljs), '&lt;b&gt;&amp;&lt;/b&gt;');
    assert.equal(W.highlightCode('<i>', 'plaintext', hljs), '&lt;i&gt;');
    assert.equal(W.highlightCode('<i>', 'python', null), '&lt;i&gt;');
    assert.equal(W.highlightCode('<'.repeat(W.HIGHLIGHT_CAP + 1), 'python', hljs).slice(0, 8), '&lt;&lt;');
    const throwing = { getLanguage: () => true, highlight: () => { throw new Error('boom'); } };
    assert.equal(W.highlightCode('a<b', 'python', throwing), 'a&lt;b');
});

test('caretPosition and lineCount give the status bar its Ln/Col', () => {
    const W = load();
    const text = 'one\ntwo\nthree';
    assert.deepEqual(plain(W.caretPosition(text, 0)), { line: 1, col: 1 });
    assert.deepEqual(plain(W.caretPosition(text, 5)), { line: 2, col: 2 });
    assert.deepEqual(plain(W.caretPosition(text, text.length)), { line: 3, col: 6 });
    assert.equal(W.lineCount(text), 3);
    assert.equal(W.lineCount(''), 1);
});

test('breadcrumbs start at the workspace root folder', () => {
    const W = load();
    const roots = [{ path: '/home/u/proj' }, { path: '/home/u/proj/sub' }];
    assert.deepEqual(plain(W.breadcrumbs('/home/u/proj/mu/app.py', roots)), ['proj', 'mu', 'app.py']);
    // The deepest matching root wins.
    assert.deepEqual(plain(W.breadcrumbs('/home/u/proj/sub/x.js', roots)), ['sub', 'x.js']);
    assert.deepEqual(plain(W.breadcrumbs('/elsewhere/y.md', roots)), ['elsewhere', 'y.md']);
    assert.deepEqual(plain(W.breadcrumbs('/home/u/proj/z.md', ['/home/u/proj'])), ['proj', 'z.md']);
});

test('statusLetter and fileHue label source control rows', () => {
    const W = load();
    assert.deepEqual(['modified', 'added', 'deleted', 'renamed', 'untracked', 'odd'].map(W.statusLetter), ['M', 'A', 'D', 'R', 'U', 'M']);
    assert.equal(typeof W.fileHue('a.py'), 'number');
    assert.ok(W.fileHue('a.py') >= 0 && W.fileHue('a.py') < W.LANE_COLOURS);
    assert.equal(W.fileHue('LICENSE'), null);
});

test('flattenTree shows any depth, only under expanded folders', () => {
    const W = load();
    const tree = [
        { path: '/r/a', name: 'a', is_dir: true, children: [
            { path: '/r/a/b', name: 'b', is_dir: true, children: [{ path: '/r/a/b/c.py', name: 'c.py', is_dir: false }] },
        ] },
        { path: '/r/z.md', name: 'z.md', is_dir: false },
    ];
    assert.deepEqual(plain(W.flattenTree(tree, {}).map(r => r.path)), ['/r/a', '/r/z.md']);
    const open = W.flattenTree(tree, { '/r/a': true, '/r/a/b': true });
    assert.deepEqual(plain(open.map(r => [r.name, r.depth])), [['a', 0], ['b', 1], ['c.py', 2], ['z.md', 0]]);
});

test('commitRef and filterCommits', () => {
    const W = load();
    assert.equal(W.commitRef({ sha: 'abcdef1234567890', short: 'abcdef1' }), '@commit:abcdef1');
    assert.equal(W.commitRef({ sha: 'abcdef1234567890' }), '@commit:abcdef12');
    const commits = [{ sha: 'aaa111', subject: 'Add zen mode', author: 'Bryan' }, { sha: 'bbb222', subject: 'Fix tree', author: 'Ann' }];
    assert.deepEqual(plain(W.filterCommits(commits, 'ZEN').map(c => c.sha)), ['aaa111']);
    assert.deepEqual(plain(W.filterCommits(commits, 'bbb').map(c => c.sha)), ['bbb222']);
    assert.equal(W.filterCommits(commits, '  ').length, 2);
});

test('relativeTime', () => {
    const W = load();
    const now = Date.parse('2026-11-07T12:00:00Z');
    assert.equal(W.relativeTime('2026-11-07T11:59:30Z', now), 'just now');
    assert.equal(W.relativeTime('2026-11-07T11:15:00Z', now), '45m ago');
    assert.equal(W.relativeTime('2026-11-07T06:00:00Z', now), '6h ago');
    assert.equal(W.relativeTime('2026-11-04T12:00:00Z', now), '3d ago');
    assert.equal(W.relativeTime('nope', now), '');
});

// Flow graph: main A-B-D-M with feature C merged at M (newest first, topo order).
const BRANCHED = [
    { sha: 'M', parents: ['D', 'C'] },
    { sha: 'D', parents: ['B'] },
    { sha: 'C', parents: ['B'] },
    { sha: 'B', parents: ['A'] },
    { sha: 'A', parents: [] },
];

test('layoutGraph keeps the first-parent line in lane 0 and gives a merged branch its own lane', () => {
    const W = load();
    const { rows, width } = W.layoutGraph(BRANCHED);
    assert.equal(width, 2);
    assert.deepEqual(plain(rows.map(r => [r.sha, r.lane])), [['M', 0], ['D', 0], ['C', 1], ['B', 0], ['A', 0]]);
    assert.equal(rows[0].merge, true);
    assert.notEqual(rows[2].colour, rows[1].colour);
    // The merge opens lane 1 below M; C's lane joins back into B above B's node.
    assert.ok(rows[0].segs.some(s => s.half === 'bottom' && s.from === 0 && s.to === 1));
    assert.ok(rows[3].segs.some(s => s.half === 'top' && s.from === 1 && s.to === 0));
    // The root commit has no line below it.
    assert.ok(!rows[4].segs.some(s => s.half === 'bottom'));
});

test('rowSvg draws one node per row and a curve for a lane change', () => {
    const W = load();
    const { rows, width } = W.layoutGraph(BRANCHED);
    const svg = W.rowSvg(rows[0], width);
    assert.equal((svg.match(/<circle /g) || []).length, 1);
    assert.match(svg, /d="M6 14C/);
});

test('buildTree sums churn into folders and sorts the hottest first', () => {
    const W = load();
    const tree = W.buildTree([
        { path: 'src/a.py', churn: 10, commits: 4 },
        { path: 'src/b.py', churn: 2, commits: 9 },
        { path: 'README.md', churn: 5, commits: 1 },
    ]);
    assert.equal(tree.churn, 17);
    assert.deepEqual(plain(tree.children.map(n => [n.name, n.churn, n.commits])), [['src', 12, 9], ['README.md', 5, 1]]);
    assert.equal(W.nodeAt(tree, 'src').files, 2);
    assert.equal(W.nodeAt(tree, 'missing/path'), tree);
});

test('squarify fills the box exactly, with area proportional to value', () => {
    const W = load();
    const rects = W.squarify([{ value: 6 }, { value: 3 }, { value: 1 }], 0, 0, 100, 50);
    const area = r => r.w * r.h;
    assert.equal(rects.length, 3);
    assert.ok(Math.abs(rects.reduce((a, r) => a + area(r), 0) - 5000) < 1e-6);
    assert.ok(Math.abs(area(rects[0]) / area(rects[2]) - 6) < 1e-6);
    assert.deepEqual(plain(W.squarify([{ value: 0 }], 0, 0, 10, 10)), []);
});

test('heat buckets are logarithmic and missing values stay cold', () => {
    const W = load();
    assert.equal(W.heat(0, 100), 0);
    assert.equal(W.heat(100, 100), 5);
    assert.ok(W.heat(10, 100) >= 3); // one hot file does not flatten the rest
    assert.equal(W.heat(5, 0), 0);
});
