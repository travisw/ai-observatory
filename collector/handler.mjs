/**
 * The collector as a Spacefast worker on a public space.
 *
 * `/collect/next` runs the one job the observatory says is most overdue (see `shared/schedule.ts`),
 * or nothing when nothing is due. Every caller asks for the same thing, so the platform's crons
 * (`sf.jsonc` beside this file), an outside uptime monitor and a person can all fire it on their
 * own clocks without doubling the work: the observatory hands each job to one caller at a time.
 *
 * `/collect/<job>` runs one named job now, due or not, for runs by hand.
 *
 * Both need the space's `CRON_SECRET` as a bearer token, which the platform adds to its own
 * scheduled calls. `/collect/next` also accepts the platform's signed `x-spacefast-cron` header,
 * which the platform strips from inbound requests, so only its scheduler can send it. The ingest
 * token never leaves the space: it is read from the environment here and sent only to the
 * observatory's mutations.
 */

import { makeContext } from "./http.mjs";
import { BY_HAND_ONLY, JOBS, runJob } from "./jobs.mjs";

/**
 * The platform ends a worker request after 30 seconds. A job that can stop part way (the
 * hosts walk) stops reading at this mark, leaving room for its last fetch's retries and its
 * closing writes.
 */
const READ_UNTIL_MS = 18_000;

/** How long a claim holds. Longer than any request can live, so a run cut off frees its job soon after. */
const HOLD_MS = 60_000;

/** How long to wait before confirming a claim, so any claim racing this one has been written. */
const CONFIRM_AFTER_MS = 1_000;

function authorized(request, env, target) {
  if (target === "next" && request.headers.has("x-spacefast-cron")) return true;
  const secret = env.CRON_SECRET;
  return Boolean(secret) && request.headers.get("authorization") === `Bearer ${secret}`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const match = /^\/collect\/([a-z-]+)$/.exec(url.pathname);
    if (!match) return new Response("Not found", { status: 404 });
    const target = match[1];
    if (!authorized(request, env, target)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    if (target !== "next" && (!JOBS[target] || BY_HAND_ONLY.has(target))) {
      return Response.json({ ok: false, error: `unknown job: ${target}` }, { status: 404 });
    }

    const lines = [];
    const log = (line) => {
      lines.push(line);
      console.log(line);
    };
    const started = Date.now();
    const owner = crypto.randomUUID();
    const context = makeContext({
      base: env.OBSERVATORY_URL,
      token: env.INGEST_TOKEN,
      githubToken: env.GITHUB_TOKEN,
      deadline: started + READ_UNTIL_MS,
      log,
    });

    let claim;
    try {
      claim = await context.mutate("claimJob", owner, HOLD_MS, target === "next" ? "" : target);
    } catch (error) {
      // The observatory could not be reached or refused the token: nothing can run, so this is a failed request.
      return Response.json({ ok: false, error: `claim failed: ${error.message}` }, { status: 502 });
    }
    if (!claim.busy && !claim.job) return Response.json({ ok: true, ran: null, reason: "nothing is due" });
    if (!claim.busy) {
      // Two callers firing together can both be handed the claim; a second later only the one whose write
      // landed last still holds it. The other stands down.
      await new Promise((resolve) => setTimeout(resolve, CONFIRM_AFTER_MS));
      const check = await context.mutate("claimJob", owner, HOLD_MS, "", true).catch(() => ({ held: false }));
      if (!check.held) claim.busy = true;
    }
    if (claim.busy) return Response.json({ ok: true, ran: null, reason: "another run holds the claim" }, { status: target === "next" ? 200 : 409 });

    context.cursor = claim.cursor ?? "";
    const result = await runJob(context, claim.job);
    let finish;
    try {
      finish = await context.mutate("finishJob", owner, claim.job, result.error ?? "", { ...(result.report ?? {}), ms: result.ms });
    } catch (error) {
      return Response.json({ ok: false, ran: claim.job, error: `finish failed: ${error.message}`, log: lines }, { status: 502 });
    }
    const body = { ok: result.ok, ran: claim.job, ms: Date.now() - started, error: result.error, late: finish.late ?? [], log: lines };
    // A job that fails on a source is on record and retried on a later call, and /api/health.json reports it
    // once it is late, so `next` still answers 200. A run asked for by name answers with its own outcome.
    return Response.json(body, { status: target === "next" || result.ok ? 200 : 500 });
  },
};
