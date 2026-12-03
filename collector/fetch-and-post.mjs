#!/usr/bin/env node
/**
 * The collector by hand, from any machine with node 18+, against any environment.
 *
 *   INGEST_TOKEN=... OBSERVATORY_URL=https://ai-observatory.view.fast \
 *     node collector/fetch-and-post.mjs [once|models|status|hosts|sources|lifecycle|daily|benchmarks|backfill-litellm|rebuild-records]
 *
 * `once` runs every scheduled job in turn. Each job is claimed from the observatory first, like a
 * worker run, so a run by hand never overlaps a scheduled one; it waits for nothing and stops with
 * an error if a run is already in progress. With no time limit here, the hosts walk reads the whole
 * catalogue in one go.
 */

import { randomUUID } from "node:crypto";

import { makeContext } from "./http.mjs";
import { BY_HAND_ONLY, JOBS, runJob } from "./jobs.mjs";

/** The scheduled jobs in the order `once` runs them. */
const ONCE = Object.keys(JOBS).filter((name) => !BY_HAND_ONLY.has(name));

/**
 * A run by hand can take minutes (a whole hosts walk), and the history replays much longer, so the claim
 * holds long enough for each. It is let go as soon as the job ends, fails, or the run is stopped.
 */
const HOLD_MS = 30 * 60_000;
const LONG_HOLD_MS = 6 * 60 * 60_000;

const requested = process.argv[2] ?? "once";
const names = requested === "once" ? ONCE : JOBS[requested] ? [requested] : null;
if (!names) {
  console.error(`unknown job: ${requested}`);
  process.exit(2);
}
if (!process.env.INGEST_TOKEN) {
  console.error("INGEST_TOKEN is required.");
  process.exit(2);
}

const context = makeContext({
  base: process.env.OBSERVATORY_URL,
  token: process.env.INGEST_TOKEN,
  githubToken: process.env.GITHUB_TOKEN,
});

let failed = 0;
for (const name of names) {
  const owner = randomUUID();
  const claim = await context.mutate("claimJob", owner, BY_HAND_ONLY.has(name) ? LONG_HOLD_MS : HOLD_MS, name);
  if (claim.busy) {
    console.error(`${name}: another run holds the claim; try again in a minute`);
    process.exit(1);
  }
  // Stopped with Ctrl-C: record the job as cut off and let the claim go, rather than leave it held for hours.
  const stop = async () => {
    await context.mutate("finishJob", owner, name, "stopped by hand", {}).catch(() => {});
    process.exit(130);
  };
  process.once("SIGINT", stop);
  context.cursor = claim.cursor ?? "";
  const result = await runJob(context, name);
  process.removeListener("SIGINT", stop);
  await context.mutate("finishJob", owner, name, result.error ?? "", { ...(result.report ?? {}), ms: result.ms });
  if (!result.ok) failed++;
}
process.exit(failed === 0 ? 0 : 1);
