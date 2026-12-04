import { DurableMemory, memoryFlags } from '../../src/api/memory';

const base = { id: 'm1', statement: 'fact', recall_count: 0 } as unknown as DurableMemory;

it('labels a memory by its health flags in display order', () => {
  expect(memoryFlags(base)).toEqual([]);
  expect(memoryFlags({ ...base, health: { never_used: true, expires_at: 1, expiring: true, oversized: true } }))
    .toEqual(['expiring', 'never used', 'oversized']);
  expect(memoryFlags({ ...base, health: { never_used: false, expires_at: null, expiring: false, oversized: false } }))
    .toEqual([]);
});
