import {
  PROGRESS_INTERVAL_MS,
  watchWalk,
} from '../../../lib/blake2b/WalkProgress';

describe('WalkProgress (patch 0068)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('reports every 30 seconds by default', () => {
    expect(PROGRESS_INTERVAL_MS).toBe(30_000);
  });

  test('reports the latest transaction at each interval until stopped', () => {
    const lines: string[] = [];
    const watch = watchWalk(
      (line) => lines.push(line),
      'D18 check of Chain Swap abc',
      1_000,
    );

    jest.advanceTimersByTime(1_000);
    expect(lines).toEqual([
      'D18 check of Chain Swap abc: 0 transaction(s) walked in 1s',
    ]);

    watch.onVisit('aa', 1);
    watch.onVisit('bb', 2);
    jest.advanceTimersByTime(1_000);
    expect(lines[1]).toBe(
      'D18 check of Chain Swap abc: 2 transaction(s) walked in 2s, now at bb',
    );

    // A slow lookup: no new visit, the same transaction again
    jest.advanceTimersByTime(1_000);
    expect(lines[2]).toBe(
      'D18 check of Chain Swap abc: 2 transaction(s) walked in 3s, now at bb',
    );

    expect(watch.stop()).toEqual({ visits: 2, elapsedMs: 3_000 });
    jest.advanceTimersByTime(10_000);
    expect(lines).toHaveLength(3);

    // Stopping twice is harmless
    expect(watch.stop().visits).toBe(2);
  });
});
