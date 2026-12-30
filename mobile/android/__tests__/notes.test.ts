import { applyChoice, findMention, noteChoices } from '../src/api/noteMentions';
import { notesPreferencesScript } from '../src/screens/notesWeb';

describe('@ note picker', () => {
  const index = { notes: [{ id: 'Home' }, { id: 'infra/Deploy' }], folders: ['infra'] };

  it('starts at the top level and drills into a folder before picking', () => {
    const top = noteChoices('', index);
    expect(top.map(c => c.label)).not.toContain('Deploy');
    const folder = top.find(c => c.kind === 'folder')!;

    const typed = 'See @';
    const opened = applyChoice(typed, findMention(typed, typed.length)!, folder);
    expect(opened).toBe('See @infra/');

    const inside = findMention(opened, opened.length)!;
    const note = noteChoices(inside.typed, index).find(c => c.kind === 'note')!;
    expect(applyChoice(opened, inside, note).trim()).toBe('See @[[infra/Deploy]]');
  });
});

describe('Notes page appearance', () => {
  it('hands the theme over under the web preference names', () => {
    const script = notesPreferencesScript({
      themeName: 'dusk', palette: null, scenery: null, accent: null, textScale: 110, baseColors: { paper: null, dusk: null },
    });
    expect(script).toContain('"mucli-theme":"dusk"');
    expect(script).toContain('"mucli-text-scale":"110"');
  });
});
