/**
 * SwapSha (patch 0068): a line in the log every so often while an ancestry
 * walk runs (the D18 check of a user's lockup, the D26 check of the provider
 * wallets), so a long check is never silent. Seen on mainnet on Dec 8: a D18
 * check walked a user's lockup history for over an hour with nothing in the
 * log after the lockup was found.
 *
 * The walk reports each transaction it visits. A timer writes the latest one,
 * so a single slow lookup (a block filter search, a block fetched from a
 * peer) still shows up, as the walk staying at the same transaction.
 */
export const PROGRESS_INTERVAL_MS = 30_000;

export type WalkWatch = {
  /** Pass as the walk's onVisit */
  onVisit: (txid: string, count: number) => void;
  /** Ends the reports; returns what the walk did */
  stop: () => { visits: number; elapsedMs: number };
};

export const watchWalk = (
  report: (line: string) => void,
  label: string,
  intervalMs = PROGRESS_INTERVAL_MS,
): WalkWatch => {
  const started = Date.now();
  let visits = 0;
  let current: string | undefined;

  const timer = setInterval(() => {
    const seconds = Math.round((Date.now() - started) / 1000);
    report(
      `${label}: ${visits} transaction(s) walked in ${seconds}s${
        current === undefined ? '' : `, now at ${current}`
      }`,
    );
  }, intervalMs);
  // A report must never keep the process alive
  timer.unref?.();

  let stopped = false;
  return {
    onVisit: (txid, count) => {
      current = txid;
      visits = count;
    },
    stop: () => {
      if (!stopped) {
        stopped = true;
        clearInterval(timer);
      }
      return { visits, elapsedMs: Date.now() - started };
    },
  };
};
