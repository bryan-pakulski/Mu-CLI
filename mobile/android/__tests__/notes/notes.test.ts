import { applyChoice, cursorAfterEdit, findMention, noteChoices } from '../../src/api/noteMentions';
import { notesPreferencesScript } from '../../src/screens/notesWeb';
import { baseShades, readableBase } from '../../src/theme/baseColor';

const index = {
  notes: [{ id: 'Home' }, { id: 'infra/Deploy' }, { id: 'infra/db/Backups' }],
  folders: ['infra', 'infra/db'],
};
const labels = (typed: string) => noteChoices(typed, index).map(c => c.label);

it('starts at the top level and drills into folders', () => {
  expect(labels('')).toEqual(['infra/', 'Home']);
  expect(labels('infra/')).toEqual([expect.stringContaining('‹'), 'db/', 'Deploy']);
});

it('writes a reference for a note and a path for a folder, mid-message too', () => {
  const value = 'see @ now';
  const mention = findMention(value, cursorAfterEdit('see  now', value))!;
  const [folder, note] = noteChoices(mention.typed, index);
  expect(applyChoice(value, mention, folder!)).toBe('see @infra/ now');
  expect(applyChoice(value, mention, note!)).toBe('see @[[Home]]  now');
});

it('keeps the chosen background readable and uses it as the canvas', () => {
  expect(readableBase('paper', 'not a colour')).toBeNull();
  const dark = readableBase('paper', '#000000')!;
  expect(dark).not.toBe('#000000');
  expect(baseShades('paper', dark).canvas).toBe(dark);
});

it('hands the app appearance to the Notes page without breaking out of the script', () => {
  const script = notesPreferencesScript({
    themeName: 'dusk', palette: null, scenery: "x'</script>", accent: null, textScale: 110,
    baseColors: { paper: null, dusk: null },
  });
  const store = new Map<string, string>([['mucli-palette', 'old']]);
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  let reloads = 0;
  const run = () => new Function('localStorage', 'document', 'location', script)(
    localStorage, { readyState: 'complete' }, { reload: () => { reloads += 1; } });
  run();
  run();
  expect(store.get('mucli-theme')).toBe('dusk');
  expect(store.has('mucli-palette')).toBe(false);
  expect(reloads).toBe(1);
});
