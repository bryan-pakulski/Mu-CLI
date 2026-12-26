// The workspace editor and diffs colour code by file type with the shared tokenizer
// (components/CodeBlock): the language comes from the path, a line becomes typed tokens.
import { highlightLine, languageForPath } from '../../src/components/CodeBlock';
import { breadcrumbs, flattenTree, seedKids } from '../../src/screens/workspace/explorer';

it('picks the language from a path and highlights Python keywords, strings and comments', () => {
  expect(languageForPath('/w/src/app.py')).toBe('python');
  expect(languageForPath('web/index.tsx')).toBe('typescript');
  expect(languageForPath('Makefile')).toBe('bash');
  expect(languageForPath('notes.unknown')).toBe('plain');
  const tokens = highlightLine('def greet(): return "hi"  # done', languageForPath('a.py'));
  const typeOf = (text: string) => tokens.find(t => t.text === text)?.type;
  expect(typeOf('def')).toBe('keyword');
  expect(typeOf('return')).toBe('keyword');
  expect(typeOf('"hi"')).toBe('string');
  expect(typeOf('# done')).toBe('comment');
  expect(tokens.map(t => t.text).join('')).toBe('def greet(): return "hi"  # done');
});

it('leaves prose and unknown files as plain text', () => {
  expect(highlightLine("it's a 'test'", languageForPath('README.md'))).toEqual([{ text: "it's a 'test'", type: 'plain' }]);
  expect(highlightLine('x = 1', 'plain')).toEqual([{ text: 'x = 1', type: 'plain' }]);
});

it('flattens the explorer tree with folders first and only open folders expanded', () => {
  const roots = [{ name: 'w', path: '/w', is_dir: true, size: null, children: [
    { name: 'b.py', path: '/w/b.py', is_dir: false, size: 1 },
    { name: 'src', path: '/w/src', is_dir: true, size: null, children: [{ name: 'a.ts', path: '/w/src/a.ts', is_dir: false, size: 1 }] },
    { name: 'lazy', path: '/w/lazy', is_dir: true, size: null, children: null },
  ] }];
  const kids = seedKids(roots);
  expect(Object.keys(kids).sort()).toEqual(['/w', '/w/src']);
  const rows = flattenTree(roots, kids, { '/w': true, '/w/lazy': true });
  expect(rows.map(r => `${r.depth}:${r.entry.name}`)).toEqual(['0:w', '1:lazy', '1:src', '1:b.py']);
  expect(rows.find(r => r.entry.name === 'lazy')!.loaded).toBe(false);
});

it('builds breadcrumbs from the workspace folder name', () => {
  expect(breadcrumbs('/home/me/repo/src/app.py', ['/home/me/repo'])).toEqual(['repo', 'src', 'app.py']);
  expect(breadcrumbs('/elsewhere/x.py', ['/home/me/repo'])).toEqual(['elsewhere', 'x.py']);
});

it.each([
  ['bash', 'npm install @scope/package@latest'],
  ['bash', 'ssh user@host'],
  ['python', '@decorator'],
  ['typescript', '@@'],
])('preserves every character when highlighting %s code containing @', (language, line) => {
  const tokens = highlightLine(line, language);
  expect(tokens.every(token => token.text.length > 0)).toBe(true);
  expect(tokens.map(token => token.text).join('')).toBe(line);
});
