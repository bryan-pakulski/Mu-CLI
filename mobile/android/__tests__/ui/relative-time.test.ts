// Rows show how long ago a session or thread was last active, so old conversations stand out.
import { relativeTime } from '../../src/ui/relativeTime';

const now = 1_800_000_000;
const ago = (seconds: number) => relativeTime(now - seconds, now);

it('says how long ago, in the largest unit that fits', () => {
  expect(ago(10)).toBe('just now');
  expect(ago(5 * 60)).toBe('5m ago');
  expect(ago(3 * 3600)).toBe('3h ago');
  expect(ago(3 * 86400)).toBe('3d ago');
  expect(ago(15 * 86400)).toBe('2w ago');
  expect(ago(120 * 86400)).toBe('4mo ago');
  expect(ago(400 * 86400)).toBe('1y ago');
});

it('shows nothing when there is no time', () => {
  expect(relativeTime(0, now)).toBe('');
  expect(relativeTime(undefined, now)).toBe('');
});
