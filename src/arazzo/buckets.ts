/**
 * Time buckets for the performance queries. A bucketed call returns one row per bucket and group, so the row count is
 * bounded to what a tool response can show.
 */

/** The accepted `interval` values: the API buckets each of these exactly. */
export const INTERVAL_SECONDS: Record<string, number> = {
  PT1M: 60,
  PT5M: 300,
  PT15M: 900,
  PT30M: 1800,
  PT1H: 3600,
  PT3H: 10_800,
  PT6H: 21_600,
  PT12H: 43_200,
  P1D: 86_400,
  P7D: 604_800,
};

export const MAX_BUCKET_ROWS = 80;

/** Buckets start on UTC calendar boundaries, so a window that starts or ends inside one still has a row for it. */
export function bucketCount(from: string, to: string, interval: string): number {
  const seconds = INTERVAL_SECONDS[interval];
  return Math.ceil(Date.parse(to) / 1000 / seconds) - Math.floor(Date.parse(from) / 1000 / seconds);
}

/**
 * Why `rows` rows are too many, and what would fit; undefined when they are within the limit. `counted` says what was
 * multiplied to get `rows` before a query. Without it, `rows` came back from the API, where empty buckets have no row,
 * so an interval smaller than the one named here might also have fitted.
 */
export function rowLimitProblem(rows: number, groups: number, window: { from: string; to: string }, counted?: string): string | undefined {
  if (rows <= MAX_BUCKET_ROWS) return undefined;
  const fits = Object.keys(INTERVAL_SECONDS).find((i) => bucketCount(window.from, window.to, i) * groups <= MAX_BUCKET_ROWS);
  const found = counted
    ? `Too many rows: ${counted}, and one call returns at most ${MAX_BUCKET_ROWS} rows (one per time bucket and group).`
    : `Too many rows: ${rows} (one per time bucket and group), and one call returns at most ${MAX_BUCKET_ROWS}.`;
  const fit = counted
    ? `The smallest interval allowed for this window and grouping is ${fits}.`
    : `An interval of ${fits} or larger fits this window and grouping.`;
  const advice = fits
    ? fit
    : 'No interval fits this window and grouping: omit interval (and "interval" from group_by) for totals over the whole window, group by fewer things (group_by ["interval"] gives one timeline), shorten the window, or restrict locationIds where the tool has that input.';
  return `${found} ${advice}`;
}
