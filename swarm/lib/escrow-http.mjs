/**
 * escrow-http.mjs — operator-only daemon routes for receipt-gated escrow jobs:
 *   POST /v1/jobs                     open + fund a job
 *   GET  /v1/jobs                     list job records
 *   GET  /v1/jobs/{id}                record + fresh on-chain state
 *   POST /v1/jobs/{id}/{action}       bind | accept | settle | release | refund | cancel
 *   POST /v1/jobs/admin/{init|pause}  config init / pause switch
 * Local validator only. See docs/KILN_ESCROW.md.
 */
import {
  JobError, openEscrowJob, escrowJobAction, getEscrowJob, listEscrowJobs, initEscrow, setEscrowPaused,
} from "./escrow-jobs.mjs";

const ACTIONS = new Set(["bind", "accept", "settle", "release", "refund", "cancel", "dispute", "resolve"]);

export async function handleEscrowJobsApi(req, res, path, url, dir, { send, readBody }) {
  if (path !== "/v1/jobs" && !path.startsWith("/v1/jobs/")) return false;
  try {
    if (req.method === "POST" && path === "/v1/jobs") return send(res, 201, await openEscrowJob(dir, await readBody(req))), true;
    if (req.method === "GET" && path === "/v1/jobs") return send(res, 200, { jobs: listEscrowJobs(dir) }), true;
    const admin = path.match(/^\/v1\/jobs\/admin\/(init|pause)$/);
    if (admin && req.method === "POST") {
      const body = await readBody(req);
      if (admin[1] === "init") return send(res, 200, await initEscrow(dir, body)), true;
      return send(res, 200, await setEscrowPaused(dir, { paused: true, ...body })), true;
    }
    const m = path.match(/^\/v1\/jobs\/(ej_[0-9a-f]{1,16})(?:\/([a-z]+))?$/);
    if (m && !m[2] && req.method === "GET") return send(res, 200, await getEscrowJob(dir, m[1], Object.fromEntries(url.searchParams))), true;
    if (m && m[2] && ACTIONS.has(m[2]) && req.method === "POST") {
      const r = await escrowJobAction(dir, m[1], m[2], await readBody(req));
      const code = m[2] === "settle" && !r.result?.submitted ? 422 : 200;
      return send(res, code, r), true;
    }
    return send(res, 404, { error: "not found" }), true;
  } catch (e) {
    if (e instanceof JobError) return send(res, e.status, { error: e.message }), true;
    if (/no escrow job record|bad job record id/.test(e.message)) return send(res, 404, { error: e.message }), true;
    throw e;
  }
}
