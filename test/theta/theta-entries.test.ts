import { describe, expect, it } from 'vitest';
import { EntryBuffer, collectEntries } from '../../src/theta/theta-entries';

describe('Theta entry buffers', () => {
  it('truncates keys and aligned summaries', () => {
    const entries = new EntryBuffer<number>(3, true);
    entries.push(0, 3, 30);
    entries.push(0, 1, 10);
    entries.truncate(1);
    expect(entries.count).toBe(1);
    expect(entries.keys).toEqual(BigUint64Array.of(3n));
    expect(entries.summaries).toEqual([30]);
  });

  it('falls back to counting when a collection size hint is too small', () => {
    const input = new EntryBuffer<string>(2, true);
    input.push(0, 1, 'one');
    input.push(0, 2, 'two');

    const result = collectEntries(input.words, input.summaries, null, (summary) => `${summary}!`, 0);
    expect(result.keys).toEqual(BigUint64Array.of(1n, 2n));
    expect(result.summaries).toEqual(['one!', 'two!']);
  });
});
