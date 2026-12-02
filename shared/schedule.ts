/**
 * What the collector reads and how often. The site owns this list: the collector asks the site
 * which job is most overdue and runs that one, so any caller on any timer (the platform's own
 * crons, an outside monitor, a person) keeps the archive current without double work.
 */

export type JobSpec = {
  job: string;
  /** How often the job should run. */
  everyMinutes: number;
  /** How long after its last good run the job counts as late, which `/api/health.json` reports. */
  lateMinutes: number;
  /**
   * Due once per UTC date rather than once per interval, for a job whose output is keyed by date (the
   * daily rollup): an interval drifts later with every delay and would sooner or later skip a date.
   */
  calendarDay?: boolean;
};

export const JOBS: JobSpec[] = [
  { job: "models", everyMinutes: 60, lateMinutes: 180 },
  { job: "status", everyMinutes: 60, lateMinutes: 180 },
  { job: "hosts", everyMinutes: 60, lateMinutes: 360 },
  { job: "sources", everyMinutes: 360, lateMinutes: 1440 },
  { job: "lifecycle", everyMinutes: 360, lateMinutes: 1440 },
  { job: "daily", everyMinutes: 1440, lateMinutes: 2880, calendarDay: true },
  { job: "benchmarks", everyMinutes: 1440, lateMinutes: 4320 },
];

/** Where a job stands: when it last started, when it last finished cleanly, and why it last failed. */
export type JobState = { startedAt: string; okAt: string; error: string; finished: boolean };

const MINUTE = 60_000;

/** A failed or cut-off run is tried again after this long, or at its usual interval if that is sooner. */
const RETRY_MINUTES = 30;

/**
 * Callers fire on their own clocks, so a job is due slightly before its interval is up. Without this, a
 * job started at 10:00:05 and checked at 11:00:02 waits for the next call and drifts later every hour.
 */
const EARLY_MINUTES = 5;

/** Readings older than this are not current, and the pages say so. */
export const STALE_MS = 3 * 60 * MINUTE;

/** A stretch with no readings longer than this is recorded, so the pages can show it instead of filling it in. */
export const GAP_MS = 24 * 60 * MINUTE;

export function isStale(iso: string | undefined | null, now = Date.now()): boolean {
  const at = Date.parse(iso ?? "");
  return !Number.isFinite(at) || now - at > STALE_MS;
}

/**
 * The job to run now: the one furthest past its due time, measured in its own intervals so an hourly job
 * an hour late outranks a daily job an hour late. A job that has never run is due first. Null when
 * nothing is due.
 */
export function pickJob(states: Map<string, JobState>, now: number): string | null {
  let best: { job: string; lateness: number } | null = null;
  const today = new Date(now).toISOString().slice(0, 10);
  for (const spec of JOBS) {
    const state = states.get(spec.job);
    const started = Date.parse(state?.startedAt ?? "");
    if (!state || !Number.isFinite(started)) return spec.job;
    const clean = state.finished && state.error === "";
    let lateness: number;
    if (spec.calendarDay) {
      // Done once a good run lands on today's date; until then, due from midnight, with failures spaced out.
      if (state.okAt.slice(0, 10) === today) continue;
      if (!clean && now - started < (RETRY_MINUTES - EARLY_MINUTES) * MINUTE) continue;
      lateness = (now - Date.parse(`${today}T00:00:00Z`)) / (spec.everyMinutes * MINUTE);
    } else {
      const wait = (clean ? spec.everyMinutes : Math.min(spec.everyMinutes, RETRY_MINUTES)) - EARLY_MINUTES;
      lateness = (now - started - wait * MINUTE) / (spec.everyMinutes * MINUTE);
    }
    if (lateness >= 0 && (!best || lateness > best.lateness)) best = { job: spec.job, lateness };
  }
  return best ? best.job : null;
}

/** Jobs whose last good run is older than they allow, oldest first. A job that never ran is late. */
export function lateJobs(states: Map<string, JobState>, now: number): { job: string; okAt: string; lateMinutes: number }[] {
  const late: { job: string; okAt: string; lateMinutes: number }[] = [];
  for (const spec of JOBS) {
    const okAt = states.get(spec.job)?.okAt ?? "";
    const at = Date.parse(okAt);
    if (!Number.isFinite(at) || now - at > spec.lateMinutes * MINUTE) late.push({ job: spec.job, okAt, lateMinutes: spec.lateMinutes });
  }
  return late.sort((a, b) => a.okAt.localeCompare(b.okAt));
}

/** A stretch with no readings from one source: the last reading before it and the first after it. */
export type Gap = { from: string; to: string };

/** The gap a moment falls in, if any. Used to say that changes first seen at a gap's end happened some time inside it. */
export function gapEndingAt(gaps: Gap[], at: string): Gap | undefined {
  return gaps.find((gap) => gap.to === at);
}
