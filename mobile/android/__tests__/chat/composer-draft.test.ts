import { mergeDraft, useComposerDraft } from '../../src/store/composerDraft';

it('a draft is taken once', () => {
  useComposerDraft.getState().setDraft('@commit:abc1234 ');
  expect(useComposerDraft.getState().take()).toBe('@commit:abc1234 ');
  expect(useComposerDraft.getState().take()).toBeNull();
});

it('a draft joins typed text with one space', () => {
  expect(mergeDraft('', 'x')).toBe('x');
  expect(mergeDraft('hi', 'x')).toBe('hi x');
  expect(mergeDraft('hi ', 'x')).toBe('hi x');
});
