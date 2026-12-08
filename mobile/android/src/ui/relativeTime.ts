/** "just now", "5m ago", "3h ago", "3d ago", "2w ago", "4mo ago", "1y ago" from epoch seconds. */
export function relativeTime(ts: number | null | undefined, now = Date.now() / 1000): string {
  if (!ts) return '';
  const s = Math.max(0, Math.round(now - Number(ts)));
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  const days = Math.floor(s / 86400);
  if (days < 14) return `${days}d ago`;
  if (days < 60) return `${Math.floor(days / 7)}w ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}
