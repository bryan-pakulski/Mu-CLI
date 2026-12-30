import { typedText } from '../src/api/typedText';

test('attached notes are hidden from the message the user typed', () => {
  expect(typedText('Follow @[[Deploy]]\n\n<attached-notes>\nsecret steps\n</attached-notes>')).toBe('Follow @[[Deploy]]');
  expect(typedText('No notes here')).toBe('No notes here');
});
