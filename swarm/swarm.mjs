#!/usr/bin/env node
/**
 * swarm.mjs — CLI for the KILN headless agent runtime.
 *
 *   swarm.mjs init [--dir PATH]
 *   swarm.mjs daemon start|stop|status|token|watchdog [--dir PATH]
 *   swarm.mjs doctor start|stop|status|report|check [--dir PATH]
 *   swarm.mjs node spawn --name N --caps CAPS --ttl SEC [--repo PATH] [--mind script|http]
 *                        [--policy never|on-failure|always] [--max-restarts N] [--dir PATH]
 *   swarm.mjs node list [--dir PATH]
 *   swarm.mjs node stop <id|name> [--dir PATH]
 *   swarm.mjs node revive <id|name> [--dir PATH]
 *   swarm.mjs node logs <id|name> [--tail N] [--dir PATH]
 *   swarm.mjs job submit --plan FILE [--name N] [--mind M] [--node ID] [--dir PATH]
 *   swarm.mjs job list [--dir PATH]
 *   swarm.mjs receipts verify [--node ID] [--dir PATH]
 *   swarm.mjs repo create --owner O --repo R [--dir PATH]
 *   swarm.mjs repo list [--dir PATH]
 *   swarm.mjs repo details <owner>/<repo> [--dir PATH]
 *   swarm.mjs repo describe <owner>/<repo> [--description D]
 *                        [--topics a,b,c] [--dir PATH]
 *   swarm.mjs promote <owner>/<repo> [--github OWNER/REPO] [--branch B]
 *                        [--rebase] [--force] [--dir PATH]
 *   swarm.mjs sites list [--dir PATH]
 *   swarm.mjs sites show <id|name> [--dir PATH]
 *   swarm.mjs sites add --name N --frontend O/R --backend O/R
 *                        [--artifact SLUG] [--app NAME|APPID] [--dir PATH]
 *   swarm.mjs sites remove <id|name> [--dir PATH]
 *   swarm.mjs workspaces list [--owner O] [--dir PATH]
 *   swarm.mjs workspaces tree [--owner O] [--dir PATH]
 *   swarm.mjs workspaces show <id|slug> [--dir PATH]
 *   swarm.mjs workspaces add --owner O --slug S --name N [--description D]
 *                        [--repos O/R,O/R] [--sites ID,ID]
 *                        [--parent ID|SLUG] [--dir PATH]
 *   swarm.mjs workspaces update <id|slug> [--name N] [--description D]
 *                        [--add-repo O/R] [--remove-repo O/R]
 *                        [--link-site ID] [--unlink-site ID]
 *                        [--parent ID|SLUG] [--no-parent] [--dir PATH]
 *   swarm.mjs workspaces remove <id|slug> --confirm SLUG [--dir PATH]
 *   swarm.mjs vc create --name N [--backend docker|local] [--width W --height H]
 *                        [--cpus C] [--memory MB] [--disk MB] [--idle SEC]
 *                        [--no-browser] [--no-network] [--dir PATH]
 *   swarm.mjs vc list|doctor [--dir PATH]
 *   swarm.mjs vc show|start|stop|toolcheck <id|name> [--dir PATH]
 *   swarm.mjs vc delete <id|name> [--purge] [--dir PATH]
 *   swarm.mjs vc exec <id|name> --cmd "<command>" [--timeout MS] [--background]
 *   swarm.mjs vc screenshot <id|name> --out FILE.png
 *   swarm.mjs vc input <id|name> --json '{"action":"click","nx":0.5,"ny":0.5}'
 *   swarm.mjs vc jobs <id|name> | vc job <id|name> <jobId> [--tail BYTES] | vc kill-job <id|name> <jobId>
 *   swarm.mjs vc handoff <id|name> --reason R [--instructions I] [--timeout SEC] [--wait]
 *   swarm.mjs vc handoff-status|cancel-handoff <id|name>
 *   swarm.mjs recv [--out DIR] [--host H] [--port P] [--trust PK,PK] [--keypair FILE]
 *                        [--once] [--extract] [--verify] [--overwrite] [--vc ID --subdir S]
 *                        [--insecure] [--transport tcp|quic] [--via HOST:PORT --token T]
 *                        [--rendezvous HOST:PORT]
 *   swarm.mjs send <path> --to HOST:PORT [--expect PUBKEY] [--streams N] [--chunk-kb KB]
 *                        [--data K] [--parity M] [--keypair FILE] [--from-vc ID] [--json]
 *                        [--insecure] [--transport tcp|quic] [--via HOST:PORT --token T]
 *                        [--rendezvous HOST:PORT] [--force-relay]
 *   swarm.mjs transfer identity|ping|receipt|relay|tree [...]   (see docs/KILN_AGENT_TRANSFER.md)
 *
 * State dir: --dir, else $KILN_SWARM_DIR, else ~/.kiln-swarm.
 */
import { spawn } from "node:child_process";
import { readFileSync, appendFileSync, existsSync, openSync, closeSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  stateDir as defaultStateDir, ensureStateDir, listNodeIds, loadNode, saveNode,
  resolveNode, pidAlive, pidIsDaemon, heartbeatAgeMs, nodeDir, loadApiToken,
  writeFileAtomicSync,
} from "./lib/state.mjs";
import { createNode, reviveNode } from "./lib/nodes.mjs";
import { loadKeypair } from "./lib/keys.mjs";
import { loadKeyFile } from "./lib/state.mjs";
import { parseCaps, capsToNames, nowSec } from "./lib/grant.mjs";
import { appendEvent, replay, newJobId } from "./lib/queue.mjs";
import { verifyReceipts, receiptsPath } from "./lib/receipts.mjs";
import { createRepo, listRepos } from "./lib/git.mjs";
import { promoteRepo } from "./lib/promote.mjs";
import {
  createSite, listSites, resolveSite, deleteSite, siteStatus,
} from "./lib/sites.mjs";
import {
  createWorkspace, listWorkspaces, workspaceTree, resolveWorkspace,
  updateWorkspace, deleteWorkspace, workspaceStatus,
} from "./lib/workspaces.mjs";
import { repoDetails, updateRepoDetails } from "./lib/repodetails.mjs";
import {
  remember, assertFact, supersedeFact, linkMemories, setCore,
  proposeMemory, resolveProposal,
  loadMemory, factsAt, recall, recallCrossRepo, buildContext, memoryStats, verifyMemory, agentAwareness,
} from "./lib/memory.mjs";
import { memorySigningPubkey, signatureSummary } from "./lib/memory-signing.mjs";
import { tickJsonPath } from "./lib/tickwatch.mjs";
import { buildDaemonSpawnEnv } from "./lib/daemon-env.mjs";
import {
  doctorStart, doctorStop, doctorAlive, doctorRun, doctorCheck,
  daemonHealth, probeBudget, readJournal, diagnose, doctorDir, doctorAgents,
} from "./lib/doctor.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > -1) args[a.slice(2, eq)] = a.slice(eq + 1);
      else if (argv[i + 1] && !argv[i + 1].startsWith("--")) args[a.slice(2)] = argv[++i];
      else args[a.slice(2)] = true;
    } else args._.push(a);
  }
  return args;
}

function dirOf(args) {
  if (args.dir) return resolve(String(args.dir));
  return defaultStateDir();
}

function need(args, k) {
  if (args[k] === undefined) { console.error(`missing --${k}`); process.exit(2); }
  return args[k];
}

function fmtTs(ts) { return new Date(ts * 1000).toISOString(); }

// ---------------------------------------------------------------- init

function cmdInit(args) {
  const dir = dirOf(args);
  ensureStateDir(dir);
  console.log(`swarm state dir: ${dir}`);
}

// ---------------------------------------------------------------- daemon

function daemonJson(dir) {
  const p = join(dir, "daemon.json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
}

function daemonStart(dir) {
  const d = daemonJson(dir);
  if (d && pidIsDaemon(d.pid, dir)) { console.error(`daemon already running pid=${d.pid}`); process.exit(1); }
  // Persistent per-state-dir config: <dir>/daemon.env supplies env the
  // starting process did not specify (see lib/daemon-env.mjs). This is
  // the single spawn choke point — `daemon start`, `daemon watchdog`
  // and the Doctor's medic (which invokes the watchdog) all reach the
  // daemon through here, so the file takes effect on the next boot
  // through any of them. Malformed lines are warned about and skipped,
  // never fatal: config trouble must not strand a daemon.
  const spawnEnv = buildDaemonSpawnEnv(dir);
  for (const p of spawnEnv.problems) {
    console.error(`daemon.env: line ${p.line} skipped (${p.reason}): ${p.text.trim()}`);
  }
  const out = openSync(join(dir, "daemon.log"), "a");
  const child = spawn(process.execPath, [join(HERE, "lib", "daemon.mjs")], {
    detached: true, stdio: ["ignore", out, out],
    env: spawnEnv.env,
  });
  child.unref();
  closeSync(out);
  console.log(`daemon starting pid=${child.pid} dir=${dir}`);
  return child.pid;
}

/**
 * True daemon health for the CLI (`daemon status` / `daemon watchdog`):
 * the pid must be alive AND the HTTP API must answer (ticket E2 — the
 * process can vanish with no log line, and a pid can be alive while the
 * API is wedged). Pid-identity (pid-reuse) checks are deliberately NOT
 * part of this verdict: they live in daemon start's lock reclamation
 * and in the Doctor, and a status check must be able to vouch for a
 * daemon-shaped API answering behind a pid it did not spawn. Fencing
 * is the Doctor's layer for the same reason.
 *
 * The API stage classifies each probe by HOW it fails:
 * - An HTTP answer is definitive: 200 is up; any other status is down,
 *   no budget spent — the daemon IS there and said so.
 * - No listener (ECONNREFUSED / ECONNRESET / …): the socket is gone.
 *   A wedged-but-alive daemon still ACCEPTS connections, so a refusal
 *   is not the slow-daemon case — confirm over a short grace (3s,
 *   riding a restart's listener gap and backlog blips), then DOWN.
 *   (The pre-budget code refused in <5s; the grace is strictly more
 *   patient than that, and `daemon watchdog` subprocess budgets stay
 *   honest.)
 * - Silence (the attempt times out): the daemon accepted but is too
 *   loaded to answer — the false-DOWN class the Doctor fix killed on
 *   2026-11-01, when this path's fixed 5s budget declared a live
 *   daemon down (it was answering in 5–11s under load) and the
 *   watchdog "recovered" a daemon that was never down. Silence is
 *   judged on the Doctor's load-aware budget (lib/doctor.mjs
 *   probeBudget, shared verbatim): DOWN only after consecutive silent
 *   probes spanning the whole load-scaled confirmation window.
 * Failed attempts and verdicts land in watchdog.log with latency +
 * load so an incident self-classifies; a first-try success is silent.
 */
const PROBE_GONE_GRACE_MS = 3000; // no-listener confirmation grace
const PROBE_GONE_CODES = ["ECONNREFUSED", "ECONNRESET", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT"];

/** One /health probe, classified: http (definitive) | gone | silent. */
async function probeHealthOnce(apiUrl, timeoutMs) {
  try {
    const res = await fetch(apiUrl + "/health", { signal: AbortSignal.timeout(timeoutMs) });
    try { await res.text(); } catch { /* body irrelevant; drained to free the socket */ }
    return { kind: "http", status: res.status };
  } catch (e) {
    const code = (e && e.cause && e.cause.code) || "";
    if (PROBE_GONE_CODES.includes(code)) return { kind: "gone", label: code.toLowerCase() };
    // Timeouts and anything unrecognized: the daemon may be alive but
    // silent — the patient class. (Undici flattens the precise error;
    // an unknown failure must never become a fast DOWN.)
    return { kind: "silent", label: "timeout" };
  }
}

async function daemonStatus(dir) {
  const d = daemonJson(dir);
  if (!d || !d.pid) return { up: false, reason: "no daemon.json — the daemon was never started here" };
  if (!pidAlive(d.pid)) {
    return { up: false, pid: d.pid, startedAt: d.startedAt, reason: `pid ${d.pid} is not alive` };
  }
  const apiUrl = d.apiUrl || "http://127.0.0.1:18787";
  const budget = probeBudget();
  const t0 = Date.now();
  let attempts = 0;
  let goneStart = null, goneCount = 0;     // current no-listener streak
  let silentStart = null, silentCount = 0; // current silence streak
  const diag = () => ({
    attempts,
    elapsedMs: Date.now() - t0,
    load1: budget.load1,
    cores: budget.cores,
    perCore: budget.perCore,
    attemptTimeoutMs: budget.attemptTimeoutMs,
    windowMs: budget.windowMs,
  });
  const fmtLoad = `load1=${Number(budget.load1).toFixed(2)} cores=${budget.cores} perCore=${Number(budget.perCore).toFixed(2)}`;
  const down = (reason) => {
    watchdogLog(dir, `probe pid=${d.pid} DOWN verdict after ${attempts} attempt(s) spanning ${Date.now() - t0}ms: ${reason}`);
    return { up: false, pid: d.pid, startedAt: d.startedAt, reason, probe: diag() };
  };
  while (true) {
    attempts += 1;
    const a0 = Date.now();
    const outcome = await probeHealthOnce(apiUrl, budget.attemptTimeoutMs);
    const latencyMs = Date.now() - a0;
    if (outcome.kind === "http" && outcome.status === 200) {
      if (attempts > 1) {
        watchdogLog(dir, `probe pid=${d.pid} up after ${attempts} attempt(s) spanning ${Date.now() - t0}ms (${fmtLoad}; attempt timeout ${budget.attemptTimeoutMs}ms, window ${budget.windowMs}ms)`);
      }
      return { up: true, pid: d.pid, startedAt: d.startedAt, apiUrl, probe: diag() };
    }
    if (outcome.kind === "http") {
      // The daemon answered and said it is not healthy — definitive.
      return down(`pid ${d.pid} alive but API returned HTTP ${outcome.status} at ${apiUrl}`);
    }
    watchdogLog(dir, `probe pid=${d.pid} attempt=${attempts} result=${outcome.label} latencyMs=${latencyMs} ${fmtLoad} attemptTimeoutMs=${budget.attemptTimeoutMs} windowMs=${budget.windowMs}`);
    const now = Date.now();
    if (outcome.kind === "gone") {
      if (goneStart === null) goneStart = now;
      goneCount += 1;
      silentStart = null; silentCount = 0;
      if (goneCount >= 2 && now - goneStart >= PROBE_GONE_GRACE_MS) {
        return down(`pid ${d.pid} alive but API not responding at ${apiUrl} — no listener after ${goneCount} probe(s) over ${now - goneStart}ms (${fmtLoad})`);
      }
    } else { // silent
      if (silentStart === null) silentStart = now;
      silentCount += 1;
      goneStart = null; goneCount = 0;
      if ((silentCount >= budget.minAttempts && now - silentStart >= budget.windowMs)
        || silentCount >= budget.maxAttempts) {
        return down(`pid ${d.pid} alive but API not responding at ${apiUrl} — sustained over ${silentCount} consecutive failed probe(s) spanning ${now - silentStart}ms (silence class; ${fmtLoad}; probe window ${budget.windowMs}ms, attempt timeout ${budget.attemptTimeoutMs}ms)`);
      }
    }
    // A pid that died mid-probe is reported as THAT, right away,
    // instead of burning the rest of the budget.
    if (!pidAlive(d.pid)) {
      return { up: false, pid: d.pid, startedAt: d.startedAt, reason: `pid ${d.pid} is not alive`, probe: diag() };
    }
    await new Promise((r) => setTimeout(r, budget.retryGapMs));
  }
}

function watchdogLog(dir, msg) {
  const line = `[watchdog ${new Date().toISOString()}] ${msg}\n`;
  try { appendFileSync(join(dir, "watchdog.log"), line); } catch { /* best effort */ }
}

/**
 * daemon watchdog — meant to run on a schedule (every 1–2 min). Checks true
 * health; restarts the daemon if down. Crash-loop guard: more than 5
 * watchdog restarts in the last hour means something is fundamentally wrong —
 * stop restarting and say so loudly instead of spinning forever.
 */
async function daemonWatchdog(dir) {
  const st = await daemonStatus(dir);
  if (st.up) return; // healthy — stay silent, the log is noise otherwise
  const statePath = join(dir, "watchdog.json");
  let state = { restarts: [] };
  try { state = JSON.parse(readFileSync(statePath, "utf8")); } catch { /* fresh */ }
  const hourAgo = Date.now() - 3600_000;
  state.restarts = (state.restarts || []).filter((t) => t > hourAgo);
  if (state.restarts.length >= 5) {
    const msg = `daemon down (${st.reason}) — NOT restarting: ${state.restarts.length} watchdog restarts in the last hour, crash loop suspected. Investigate ${join(dir, "daemon.log")} manually.`;
    watchdogLog(dir, msg);
    console.error(msg);
    process.exit(1);
  }
  watchdogLog(dir, `daemon down (${st.reason}) — restarting`);
  daemonStart(dir);
  // Give it a moment, then verify the restart actually took.
  await new Promise((r) => setTimeout(r, 4000));
  const st2 = await daemonStatus(dir);
  if (st2.up) {
    state.restarts.push(Date.now());
    try { writeFileAtomicSync(statePath, JSON.stringify(state) + "\n"); } catch { /* best effort */ }
    watchdogLog(dir, `restarted ok pid=${st2.pid}`);
    console.log(`daemon restarted pid=${st2.pid}`);
  } else {
    const msg = `daemon restart attempted but still down (${st2.reason})`;
    watchdogLog(dir, msg);
    console.error(msg);
    process.exit(1);
  }
}

/** One-line tick-instrumentation summary for `daemon status`, from tick.json. */
function tickStatusLine(dir) {
  try {
    const p = tickJsonPath(dir);
    if (!existsSync(p)) return "tick: no tick data yet";
    const t = JSON.parse(readFileSync(p, "utf8"));
    if (!t || !Number.isFinite(t.lastTickEndMs)) return "tick: tick data unreadable";
    const ageS = Math.max(0, Math.round((Date.now() - t.lastTickEndMs) / 1000));
    const avg = Number.isFinite(t.avgTickMs) ? Math.round(t.avgTickMs) : "?";
    const max = Number.isFinite(t.maxTickMs) ? Math.round(t.maxTickMs) : "?";
    const n = Number.isFinite(t.tickCount) ? t.tickCount : "?";
    return `tick: last completed ${ageS}s ago, avg=${avg}ms max=${max}ms count=${n}`;
  } catch {
    return "tick: tick data unreadable";
  }
}

async function cmdDaemon(args) {
  const sub = args._[1];
  const dir = dirOf(args);
  ensureStateDir(dir);
  if (sub === "start") {
    daemonStart(dir);
  } else if (sub === "stop") {
    const d = daemonJson(dir);
    if (!d || !pidIsDaemon(d.pid, dir)) { console.log("daemon not running"); return; }
    process.kill(d.pid, "SIGTERM");
    console.log(`daemon stop signaled pid=${d.pid} (workers left running — persistent)`);
  } else if (sub === "status") {
    const st = await daemonStatus(dir);
    if (st.up) {
      console.log(`daemon: running pid=${st.pid} since ${st.startedAt}`);
      console.log(`api: ${st.apiUrl} (127.0.0.1 only, bearer token in ${join(dir, "api.token")})`);
      if (st.probe && st.probe.attempts > 1) {
        console.log(`probe: answered after ${st.probe.attempts} attempts spanning ${st.probe.elapsedMs}ms (load-aware budget: attempt timeout ${st.probe.attemptTimeoutMs}ms, window ${st.probe.windowMs}ms)`);
      }
      console.log(tickStatusLine(dir));
    } else {
      console.log(`daemon: DOWN (${st.reason})`);
      console.log(`fix: start it with: node swarm.mjs daemon start`);
    }
    const ids = listNodeIds(dir);
    let idle = 0, working = 0, dead = 0;
    for (const id of ids) {
      const n = loadNode(dir, id);
      const a = pidAlive(n.workerPid);
      if (!a) dead++;
      else if (existsSync(join(nodeDir(dir, id), "job.json"))) working++;
      else idle++;
    }
    const jobs = replay(dir);
    const pending = [...jobs.values()].filter((j) => j.status === "pending").length;
    console.log(`nodes: ${ids.length} (idle=${idle} working=${working} dead=${dead})  jobs: ${jobs.size} total, ${pending} pending`);
    if (!st.up) process.exit(1);
  } else if (sub === "watchdog") {
    await daemonWatchdog(dir);
  } else if (sub === "token") {
    console.log(loadApiToken(dir));
  } else { console.error("usage: daemon start|stop|status|token|watchdog"); process.exit(2); }
}

// ---------------------------------------------------------------- doctor

async function cmdDoctor(args) {
  const sub = args._[1];
  const dir = dirOf(args);
  ensureStateDir(dir);
  if (sub === "_run") { await doctorRun(dir); return; } // detached loop; not for humans
  if (sub === "start") {
    const r = doctorStart(dir);
    console.log(r.already ? `doctor already running pid=${r.pid}` : `doctor starting pid=${r.pid} dir=${dir}`);
  } else if (sub === "stop") {
    const r = doctorStop(dir);
    console.log(r.stopped ? `doctor stop signaled pid=${r.pid}` : `doctor not running (${r.reason})`);
  } else if (sub === "status") {
    const alive = doctorAlive(dir);
    let since = "";
    try {
      const d = JSON.parse(readFileSync(join(doctorDir(dir), "doctor.json"), "utf8"));
      since = d.startedAt ? ` since ${d.startedAt}` : "";
    } catch { /* no pidfile */ }
    console.log(alive ? `doctor: running${since}` : "doctor: not running");
    const st = await daemonHealth(dir);
    console.log(st.up ? `daemon: running pid=${st.pid} since ${st.startedAt}` : `daemon: DOWN (${st.reason})`);
    const deaths = readJournal(dir).filter((e) => e.type === "death");
    const last = deaths.length ? deaths[deaths.length - 1].ts : null;
    console.log(`deaths recorded: ${deaths.length}${last ? ` (last ${last})` : ""}`);
    console.log(`agents: ${doctorAgents(dir).map((a) => `${a.name}=${a.state}`).join(" ")}`);
    if (!alive) process.exit(1);
  } else if (sub === "report") {
    const dg = diagnose(dir);
    const events = readJournal(dir);
    const deaths = events.filter((e) => e.type === "death");
    console.log(`doctor report for ${dir}`);
    console.log(`journal: ${events.length} events, ${deaths.length} deaths`);
    for (const e of deaths.slice(-5)) {
      console.log(`  death ${e.ts} pid=${e.pid ?? "?"} uptime=${e.uptimeSec ?? "?"}s mem=${e.memAvailableMb ?? "?"}MB stale=[${(e.preDeathStaleWorkers || []).join(",")}]`);
      console.log(`        reason: ${e.reason}`);
    }
    console.log(`diagnosis: ${dg.verdict}`);
    console.log(dg.hypothesis);
    // Virtual computers ride along in the report (never in `check`: the
    // cron stays quiet about anything but the daemon itself).
    try {
      const vc = await apiCall(dir, "GET", "/v1/vcomputers/doctor");
      const up = vc.computers.filter((c) => c.status === "running").length;
      console.log(`virtual computers: ${vc.computers.length} (${up} running); backends: ${Object.entries(vc.backends).map(([n, b]) => `${n}=${b.ok ? "ok" : "unavailable"}`).join(" ")}`);
      for (const p of vc.problems) console.log(`  problem: ${p}`);
    } catch (e) {
      console.log(`virtual computers: unknown (${e.message})`);
    }
  } else if (sub === "check") {
    const { lines, exitCode } = await doctorCheck(dir);
    for (const l of lines) console.log(l);
    if (exitCode !== 0) process.exit(1);
  } else { console.error("usage: doctor start|stop|status|report|check"); process.exit(2); }
}

// ---------------------------------------------------------------- node

async function cmdNode(args) {
  const sub = args._[1];
  const dir = dirOf(args);
  ensureStateDir(dir);
  if (sub === "spawn") {
    const name = need(args, "name");
    const caps = parseCaps(need(args, "caps"));
    const ttl = parseInt(need(args, "ttl"), 10);
    if (!(ttl > 0)) { console.error("--ttl must be positive seconds"); process.exit(2); }
    const node = await createNode(dir, {
      name: String(name),
      caps,
      expiresAt: nowSec() + ttl,
      repo: args.repo ? String(args.repo) : null,
      mind: String(args.mind || "script"),
      restartPolicy: String(args.policy || "on-failure"),
      maxRestarts: args["max-restarts"] ? parseInt(args["max-restarts"], 10) : 3,
    });
    console.log(`spawned node ${node.name}`);
    console.log(`  id:   ${node.id}`);
    console.log(`  caps: ${node.grant.capabilities} [${capsToNames(node.grant.capabilities).join(",")}] until ${fmtTs(node.grant.expiresAt)}`);
    console.log(`  work: ${node.workdir}`);
    const d = daemonJson(dir);
    console.log(d && pidAlive(d.pid)
      ? "  daemon will start the worker on its next tick"
      : "  daemon not running — start it to launch the worker");
  } else if (sub === "list") {
    const ids = listNodeIds(dir);
    if (!ids.length) { console.log("(no nodes)"); return; }
    for (const id of ids) {
      const n = loadNode(dir, id);
      const alive = pidAlive(n.workerPid);
      const hb = heartbeatAgeMs(dir, id);
      const st = !alive ? "dead" : hb > 30000 ? "stale" : existsSync(join(nodeDir(dir, id), "job.json")) ? "working" : "idle";
      const exp = n.grant.expiresAt <= nowSec() ? "EXPIRED" : `until ${fmtTs(n.grant.expiresAt)}`;
      console.log(`${id.slice(0, 12)}…  ${n.name.padEnd(14)} ${st.padEnd(7)} pid=${String(n.workerPid || "-").padEnd(7)} caps=[${capsToNames(n.grant.capabilities).join(",")}] ${exp}${n.grant.parent ? ` parent=${n.grant.parent.slice(0, 8)}…` : ""}`);
    }
  } else if (sub === "stop") {
    if (!args._[2]) { console.error("usage: node stop <id|name>"); process.exit(2); }
    const id = resolveNode(dir, args._[2]);
    const n = loadNode(dir, id);
    if (n.workerPid && pidAlive(n.workerPid)) {
      process.kill(n.workerPid, "SIGTERM");
      n.workerPid = null; n.lastExit = 0; saveNode(dir, n);
      console.log(`stopped worker for ${n.name}`);
    } else console.log(`${n.name}: no live worker`);
  } else if (sub === "revive") {
    if (!args._[2]) { console.error("usage: node revive <id|name>"); process.exit(2); }
    const { node: n, was } = reviveNode(dir, args._[2]);
    console.log(`revived node ${n.name}: restart budget reset (${was} → 0), last exit cleared`);
    const d = daemonJson(dir);
    console.log(d && pidAlive(d.pid)
      ? "  daemon will respawn the worker on its next tick (autostart + restart policy permitting)"
      : "  daemon not running — the worker starts when the daemon does");
  } else if (sub === "logs") {
    if (!args._[2]) { console.error("usage: node logs <id|name>"); process.exit(2); }
    const id = resolveNode(dir, args._[2]);
    const n = loadNode(dir, id);
    const tail = args.tail ? parseInt(args.tail, 10) : 50;
    for (const f of ["stdout.log", "stderr.log"]) {
      const p = join(nodeDir(dir, id), f);
      console.log(`--- ${n.name} ${f} ---`);
      if (!existsSync(p)) { console.log("(empty)"); continue; }
      const lines = readFileSync(p, "utf8").split("\n");
      console.log(lines.slice(-tail).join("\n"));
    }
  } else { console.error("usage: node spawn|list|stop|logs"); process.exit(2); }
}

// ---------------------------------------------------------------- job

async function cmdJob(args) {
  const sub = args._[1];
  const dir = dirOf(args);
  ensureStateDir(dir);
  if (sub === "submit") {
    const planFile = need(args, "plan");
    const plan = JSON.parse(readFileSync(resolve(String(planFile)), "utf8"));
    if (!plan || !Array.isArray(plan.steps)) { console.error("plan file must be JSON with steps[]"); process.exit(2); }
    const job = {
      id: newJobId(),
      name: String(args.name || `job-${Date.now()}`),
      plan, mind: String(args.mind || "script"),
    };
    if (args.node) job.node = resolveNode(dir, String(args.node));
    if (args.repo) job.repo = String(args.repo);
    appendEvent(dir, "submit", { job });
    console.log(`submitted ${job.id} (${job.plan.steps.length} steps, mind=${job.mind})`);
  } else if (sub === "list") {
    const jobs = [...replay(dir).values()].sort((a, b) => a.submittedAt - b.submittedAt);
    if (!jobs.length) { console.log("(no jobs)"); return; }
    for (const j of jobs) {
      console.log(`${j.id}  ${j.status.padEnd(8)} ${j.name}  node=${j.node ? j.node.slice(0, 8) + "…" : "-"}${j.summary ? `  ${j.summary.slice(0, 80)}` : ""}${j.error ? `  ERROR: ${j.error.slice(0, 80)}` : ""}`);
    }
  } else if (sub === "escrow") {
    await cmdJobEscrow(args);
  } else { console.error("usage: job submit|list|escrow <init|pause|open|bind|accept|settle|release|refund|cancel|show|list>"); process.exit(2); }
}

// Receipt-gated escrow jobs (docs/KILN_ESCROW.md). Local validator only.
async function cmdJobEscrow(args) {
  const sub = args._[2];
  const dir = dirOf(args);
  ensureStateDir(dir);
  const J = await import("./lib/escrow-jobs.mjs");
  const body = {
    rpc: args.rpc, programId: args.program,
    payerKeypair: args["payer-keypair"], workerKeypair: args["worker-keypair"],
    receiptSignerKeypair: args["receipt-signer-keypair"], feePayerKeypair: args["fee-payer-keypair"],
    adminKeypair: args["admin-keypair"], arbiterKeypair: args["arbiter-keypair"],
    arbiter: args.arbiter, challengeWindow: args["challenge-window"],
    payWorker: args["pay-worker"] !== undefined ? String(args["pay-worker"]) !== "false" : undefined,
    worker: args.worker, receiptSigner: args["receipt-signer"], mint: args.mint, amount: args.amount,
    jobId: args["job-id"], deadlineIn: args["deadline-in"], deadline: args.deadline,
    manifestId: args["manifest-id"], manifestFile: args.manifest, file: args.file,
    paused: args.paused === undefined ? undefined : String(args.paused) !== "false",
    release: args["no-release"] ? false : true,
  };
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
  const id = args._[3];
  const out = (v) => console.log(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2));
  try {
    if (sub === "init") return out(await J.initEscrow(dir, body));
    if (sub === "pause") return out(await J.setEscrowPaused(dir, { ...body, paused: body.paused !== false }));
    if (sub === "unpause") return out(await J.setEscrowPaused(dir, { ...body, paused: false }));
    if (sub === "open") return out(await J.openEscrowJob(dir, body));
    if (sub === "list") return out(J.listEscrowJobs(dir).map((r) => ({ id: r.id, job: r.job, status: r.onchain?.status })));
    if (sub === "show") return out(await J.getEscrowJob(dir, id, body));
    if (["bind", "accept", "settle", "release", "refund", "cancel", "dispute", "resolve"].includes(sub)) {
      if (!id) { console.error(`usage: job escrow ${sub} <record-id> ...`); process.exit(2); }
      const r = await J.escrowJobAction(dir, id, sub, body);
      out(r);
      if (sub === "settle" && !r.result?.submitted) process.exit(3);
      return;
    }
    console.error("usage: job escrow <init|pause|unpause|open|bind|accept|settle|release|refund|cancel|dispute|resolve|show|list> [--rpc URL] ...");
    process.exit(2);
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------- receipts

function cmdReceipts(args) {
  const sub = args._[1];
  const dir = dirOf(args);
  if (sub === "verify") {
    let ids = listNodeIds(dir);
    if (args.node) ids = [resolveNode(dir, String(args.node))];
    let allOk = true;
    for (const id of ids) {
      const n = loadNode(dir, id);
      const kp = loadKeypair(loadKeyFile(dir, id));
      const v = verifyReceipts(dir, id, kp);
      console.log(`${n.name} (${id.slice(0, 12)}…): ${v.ok ? `OK — ${v.count} receipts, chain intact` : `FAIL — ${v.error}`}`);
      if (!v.ok) allOk = false;
    }
    process.exit(allOk ? 0 : 1);
  } else { console.error("usage: receipts verify"); process.exit(2); }
}

// ---------------------------------------------------------------- repo (KILN-native git hosting)

function apiBase(dir) {
  const d = daemonJson(dir);
  if (d && d.apiUrl) return d.apiUrl;
  return "http://127.0.0.1:18787";
}

async function apiCall(dir, method, p, body) {
  const token = loadApiToken(dir);
  let res;
  try {
    res = await fetch(apiBase(dir) + p, {
      method,
      headers: {
        "authorization": `Bearer ${token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    // fetch() throws a bare TypeError("fetch failed") when nothing listens.
    // Translate connection-level failures into an actionable message.
    if (isConnFailure(e)) throw new DaemonDownError(dir);
    throw e;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `api ${res.status}`);
  return data;
}

/** Thrown when the swarm daemon API doesn't answer. Carries the fix. */
class DaemonDownError extends Error {
  constructor(dir) {
    super(daemonDownMessage(dir));
    this.name = "DaemonDownError";
  }
}

function daemonDownMessage(dir) {
  const url = apiBase(dir);
  const d = daemonJson(dir);
  const startHint = "start it with: node swarm.mjs daemon start";
  if (d && d.pid) {
    return `swarm daemon not responding at ${url} ` +
      `(it was started as pid ${d.pid}${d.startedAt ? ` at ${d.startedAt}` : ""} — it may have died). ${startHint}`;
  }
  return `swarm daemon is not running (no answer at ${url}). ${startHint}`;
}

/** Short stderr note for the repo local-fallback path. */
function daemonDownNote(dir) {
  const d = daemonJson(dir);
  if (d && d.pid) return `(daemon was started as pid ${d.pid} but isn't responding — working from local state)`;
  return `(daemon not running — working from local state)`;
}

function isConnFailure(e) {
  if (!(e instanceof Error)) return false;
  const code = e.cause && typeof e.cause === "object" ? e.cause.code : undefined;
  if (code) {
    return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ECONNRESET", "ETIMEDOUT"].includes(code);
  }
  // undici throws TypeError("fetch failed") with a cause in practice, but
  // match the message as a last resort so the user never sees the bare form.
  return /fetch failed/i.test(e.message);
}

/** Clone URL the daemon will serve this repo at once it is up. */
function localCloneUrl(dir, owner, repo) {
  try {
    const port = new URL(apiBase(dir)).port || "18787";
    return `http://127.0.0.1:${port}/git/${owner}/${repo}`;
  } catch {
    return `http://127.0.0.1:18787/git/${owner}/${repo}`;
  }
}

function printRepoRows(repos) {
  if (!repos.length) { console.log("(no repos)"); return; }
  for (const x of repos) {
    console.log(`${x.owner}/${x.repo}${x.createdAt ? `  created ${x.createdAt}` : ""}`);
  }
}

async function cmdRepo(args) {
  const sub = args._[1];
  const dir = dirOf(args);
  ensureStateDir(dir);
  if (sub === "create") {
    const owner = need(args, "owner");
    const repo = need(args, "repo");
    try {
      const r = await apiCall(dir, "POST", `/git/${owner}/${repo}`);
      console.log(`created repo ${r.owner}/${r.repo}`);
      console.log(`  clone: ${r.cloneUrl}`);
    } catch (e) {
      if (!(e instanceof DaemonDownError)) throw e;
      // Local fallback: the daemon's create path is literally this same
      // function (lib/git.mjs createRepo), so a locally-created repo is
      // served identically once the daemon starts.
      const r = createRepo(dir, owner, repo);
      console.log(`created repo ${r.owner}/${r.repo} ${daemonDownNote(dir)}`);
      console.log(`  clone: ${localCloneUrl(dir, r.owner, r.repo)} (works once the daemon is up)`);
      console.log(`  start it with: node swarm.mjs daemon start`);
    }
  } else if (sub === "list") {
    try {
      const r = await apiCall(dir, "GET", "/git");
      printRepoRows(r.repos);
    } catch (e) {
      if (!(e instanceof DaemonDownError)) throw e;
      // Local fallback: the daemon's list path scans the same directory.
      const repos = listRepos(dir);
      if (repos.length) console.error(daemonDownNote(dir));
      printRepoRows(repos);
    }
  } else if (sub === "details") {
    // Local read, like `workspaces show`: details are derived live from
    // the hosted bare repo — no daemon needs to be running.
    if (!args._[2]) { console.error("usage: repo details <owner>/<repo>"); process.exit(2); }
    const [owner, repo] = splitOwnerRepo(args._[2], "repo details target");
    console.log(JSON.stringify(repoDetails(dir, owner, repo), null, 2));
  } else if (sub === "describe") {
    if (!args._[2]) { console.error("usage: repo describe <owner>/<repo> [--description D] [--topics a,b,c]"); process.exit(2); }
    const [owner, repo] = splitOwnerRepo(args._[2], "repo describe target");
    const patch = {};
    if (args.description !== undefined) patch.description = String(args.description);
    if (args.topics !== undefined) patch.topics = csv(args.topics);
    console.log(JSON.stringify(updateRepoDetails(dir, owner, repo, patch), null, 2));
  } else { console.error("usage: repo create|list|details|describe"); process.exit(2); }
}

// ---------------------------------------------------------------- promote (KILN -> GitHub)

function splitOwnerRepo(s, what) {
  const i = typeof s === "string" ? s.indexOf("/") : -1;
  if (i <= 0 || i === s.length - 1) {
    console.error(`usage: ${what} must be <owner>/<repo>`);
    process.exit(2);
  }
  return [s.slice(0, i), s.slice(i + 1)];
}

async function cmdPromote(args) {
  const dir = dirOf(args);
  ensureStateDir(dir);
  const target = args._[1];
  if (!target) {
    console.error("usage: promote <owner>/<repo> [--github OWNER/REPO] [--branch B] [--rebase] [--force]");
    process.exit(2);
  }
  const [owner, repo] = splitOwnerRepo(target, "promote target");
  let githubOwner, githubRepo;
  if (args.github) [githubOwner, githubRepo] = splitOwnerRepo(String(args.github), "--github");
  const r = await promoteRepo(dir, owner, repo, {
    githubOwner,
    githubRepo,
    branch: args.branch ? String(args.branch) : undefined,
    rebase: !!args.rebase,
    force: !!args.force,
  });
  // One-screen receipt (KILN standard shape; token never printed).
  console.log(`🔥 KILN · ${r.repo} → GitHub ${r.github || "(no destination)"}${r.branch ? "@" + r.branch : ""}`);
  console.log(`  source ${r.sourceBranch || "?"} @ ${(r.sourceTip || "").slice(0, 7)} · ${r.commitsPlanned} of ${r.commitsTotal} commit(s)${r.rebased ? " · rebased onto GitHub tip" : ""}${r.forced ? " · FORCED" : ""}`);
  for (const c of r.commits) {
    console.log(`  built ${c.from.slice(0, 12)} -> ${c.to.slice(0, 12)} (${c.blobs} blobs) ${c.subject}`);
  }
  for (const w of r.warnings) console.log(`  ⚠ ${w}`);
  if (r.ok) {
    console.log(r.note ? `✅ ${r.note}` : `✅ promoted${r.newTip ? ` → ${r.newTip.slice(0, 12)}` : ""}`);
    console.log(`  ${r.url}`);
  } else {
    console.log(`❌ ${r.error.stage}: ${r.error.message}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------- memory (per-repo)

function repoArg(args) {
  const s = need(args, "repo");
  const i = String(s).indexOf("/");
  if (i <= 0 || i === String(s).length - 1) { console.error("--repo must be <owner>/<repo>"); process.exit(2); }
  return [String(s).slice(0, i), String(s).slice(i + 1)];
}
function csv(v) {
  return v === undefined || v === true ? [] : String(v).split(",").map((x) => x.trim()).filter(Boolean);
}

async function cmdMemory(args) {
  const sub = args._[1];
  const dir = dirOf(args);
  ensureStateDir(dir);
  // Phase 6 cross-repo recall: `memory recall-all --q <query>` (or
  // `memory recall --repo '*'`). No --repo: the query fans out over
  // every repo chain in the state dir; excluded (unverifiable)
  // chains are reported on stderr, never silently skipped.
  if (sub === "recall-all" || (sub === "recall" && (args.all === true || args.repo === "*" || args.repo === "*/*"))) {
    const r = recallCrossRepo(dir, String(need(args, "q")), {
      limit: args.limit ? Number(args.limit) : 10,
      kinds: csv(args.kinds),
      tags: csv(args.tags),
      asOf: args.asof ? String(args.asof) : undefined,
      since: args.since ? String(args.since) : undefined,
      until: args.until ? String(args.until) : undefined,
      includeSuperseded: !!args.superseded,
    });
    if (args.json) {
      console.log(JSON.stringify(r, null, 2));
    } else {
      for (const x of r.results) {
        console.log(`${x.score.toFixed(3)}  ${x.repo}  ${x.kind.padEnd(7)} seq=${x.seq} via=${x.via} engine=${x.engine}  ${x.title || x.text.slice(0, 80)}`);
      }
      if (!r.results.length) console.log("(no recall hits)");
      for (const s of r.repos) {
        if (s.status === "empty") console.error(`[memory: ${s.repo} has no memory]`);
      }
    }
    for (const ex of r.excluded) {
      console.error(`[memory: EXCLUDED ${ex.repo} — chain failed verification: ${ex.error}]`);
    }
    return;
  }
  const [owner, repo] = repoArg(args);
  const actor = args.actor ? String(args.actor) : "cli";
  if (sub === "remember") {
    const content = args.file ? readFileSync(resolve(String(args.file)), "utf8") : need(args, "content");
    const r = remember(dir, owner, repo, {
      title: args.title, kind: args.kind, content: String(content),
      tags: csv(args.tags), entities: csv(args.entities),
      eventDate: args.date, actor,
      source: args.source ? { type: "ref", ref: String(args.source) } : undefined,
    });
    console.log(`remembered ${r.event.id} (seq ${r.event.seq}) in ${owner}/${repo} @ ${r.commit.slice(0, 12)}`);
  } else if (sub === "fact") {
    const r = assertFact(dir, owner, repo, {
      subject: need(args, "subject"), predicate: need(args, "predicate"), object: need(args, "object"),
      sourceEpisodes: csv(need(args, "sources")), supersedes: csv(args.supersedes),
      validFrom: args.from, actor,
    });
    console.log(`fact ${r.event.id} (seq ${r.event.seq}) @ ${r.commit.slice(0, 12)}`);
  } else if (sub === "supersede") {
    const r = supersedeFact(dir, owner, repo, { fact: need(args, "fact"), reason: args.reason, actor });
    console.log(`superseded via ${r.event.id} (seq ${r.event.seq}) @ ${r.commit.slice(0, 12)}`);
  } else if (sub === "link") {
    const r = linkMemories(dir, owner, repo, { from: need(args, "from"), to: need(args, "to"), relation: need(args, "relation"), actor });
    console.log(`linked ${r.event.id} (seq ${r.event.seq}) @ ${r.commit.slice(0, 12)}`);
  } else if (sub === "core") {
    const r = setCore(dir, owner, repo, { label: need(args, "label"), value: need(args, "value"), description: args.description, actor });
    console.log(`core "${r.event.label}" set (seq ${r.event.seq}) @ ${r.commit.slice(0, 12)}`);
  } else if (sub === "core-get") {
    console.log(JSON.stringify(loadMemory(dir, owner, repo).core, null, 2));
  } else if (sub === "facts") {
    const st = loadMemory(dir, owner, repo);
    const asOf = args.asof ? Math.floor(Date.parse(String(args.asof)) / 1000) : Math.floor(Date.now() / 1000);
    console.log(JSON.stringify(factsAt(st, asOf, !!args.all), null, 2));
  } else if (sub === "recall") {
    const r = recall(dir, owner, repo, String(need(args, "q")), { limit: args.limit ? Number(args.limit) : 10 });
    for (const x of r.results) {
      console.log(`${x.score.toFixed(3)}  ${x.kind.padEnd(7)} seq=${x.seq} via=${x.via}  ${x.title || x.text.slice(0, 80)}`);
    }
    if (!r.results.length) console.log("(no recall hits)");
  } else if (sub === "context") {
    const pack = buildContext(dir, owner, repo, {
      query: args.q ? String(args.q) : undefined,
      budgetTokens: args.budget ? Number(args.budget) : 4000,
    });
    console.log(pack.text);
    console.error(`[memory: ${pack.usedTokens}/${pack.budgetTokens} tokens${pack.overBudget ? " OVER BUDGET (core alone exceeds it)" : ""}]`);
  } else if (sub === "sit") {
    const brief = agentAwareness(dir, owner, repo, {
      query: args.q ? String(args.q) : undefined,
      budgetTokens: args.budget ? Number(args.budget) : 1200,
    });
    console.log(brief.text);
  } else if (sub === "propose-fact") {
    const r = proposeMemory(dir, owner, repo, {
      kind: "fact",
      payload: {
        subject: need(args, "subject"), predicate: need(args, "predicate"), object: need(args, "object"),
        sourceEpisodes: csv(need(args, "sources")), supersedes: csv(args.supersedes),
        validFrom: args.from, confidence: args.confidence ? Number(args.confidence) : undefined,
      },
      rationale: args.rationale ? String(args.rationale) : "",
      actor,
    });
    console.log(`proposed fact ${r.event.id} (seq ${r.event.seq}) — pending ratification`);
  } else if (sub === "propose-link") {
    const r = proposeMemory(dir, owner, repo, {
      kind: "link",
      payload: { from: need(args, "from"), to: need(args, "to"), relation: need(args, "relation") },
      rationale: args.rationale ? String(args.rationale) : "",
      actor,
    });
    console.log(`proposed link ${r.event.id} (seq ${r.event.seq}) — pending ratification`);
  } else if (sub === "propose-core") {
    const r = proposeMemory(dir, owner, repo, {
      kind: "core",
      payload: { label: need(args, "label"), value: need(args, "value"), description: args.description },
      rationale: args.rationale ? String(args.rationale) : "",
      actor,
    });
    console.log(`proposed core ${r.event.id} (seq ${r.event.seq}) — pending ratification`);
  } else if (sub === "proposals") {
    const st = loadMemory(dir, owner, repo);
    const want = args.status ? String(args.status) : null;
    const list = want ? st.proposals.filter((x) => x.status === want) : st.proposals;
    for (const p of list) {
      const what = p.proposalKind === "fact"
        ? `${p.payload.subject} ${p.payload.predicate} ${p.payload.object}`
        : p.proposalKind === "link" ? `${p.payload.from} -[${p.payload.relation}]-> ${p.payload.to}` : `core "${p.payload.label}"`;
      console.log(`${p.id}  ${p.status.padEnd(8)} ${p.proposalKind.padEnd(4)} by ${p.actor}  ${what}${p.rationale ? `  — ${p.rationale}` : ""}`);
    }
    if (!list.length) console.log("(no proposals)");
  } else if (sub === "ratify" || sub === "reject") {
    const r = resolveProposal(dir, owner, repo, {
      proposal: need(args, "proposal"),
      decision: sub === "ratify" ? "ratified" : "rejected",
      reason: args.reason ? String(args.reason) : "",
      actor,
    });
    console.log(`${r.decision} ${r.proposal.id}${r.materialized ? ` → materialized as ${r.materialized.type} ${r.materialized.id}` : ""} @ ${r.commit.slice(0, 12)}`);
  } else if (sub === "stats") {
    console.log(JSON.stringify(memoryStats(dir, owner, repo), null, 2));
  } else if (sub === "verify") {
    const v = verifyMemory(dir, owner, repo);
    console.log(JSON.stringify(v, null, 2));
    if (!v.ok) process.exit(1);
  } else if (sub === "pubkey") {
    // Phase 2 discovery: the state dir's memory signing key (public
    // half only — the private key never leaves <dir>/memory-signing.key)
    // plus this repo's signature posture. Creates the key on first use.
    const pub = memorySigningPubkey(dir, { create: true });
    const st = loadMemory(dir, owner, repo);
    console.log(JSON.stringify({ ...pub, repo: `${owner}/${repo}`, signatures: signatureSummary(st.events) }, null, 2));
  } else {
    console.error("usage: memory remember|fact|supersede|link|core|core-get|facts|recall|context|sit|stats|verify|pubkey|propose-fact|propose-link|propose-core|proposals|ratify|reject --repo <owner>/<repo> [...]  ·  memory recall-all --q <query> [--limit N] [--json] (cross-repo, phase 6)");
    process.exit(2);
  }
}

// ---------------------------------------------------------------- sites (frontend + backend + artifact + app)

async function cmdSites(args) {
  const sub = args._[1];
  const dir = dirOf(args);
  ensureStateDir(dir);
  if (sub === "add") {
    // Works purely on local state (registry + repo memory + git), like
    // `memory` — no daemon needed. Memory linkage is written on create.
    const site = createSite(dir, {
      name: need(args, "name"),
      frontend: String(need(args, "frontend")),
      backend: String(need(args, "backend")),
      artifact: args.artifact ? String(args.artifact) : undefined,
      computeApp: args.app ? String(args.app) : undefined,
      actor: "cli",
    });
    console.log(`site ${site.name} (${site.id})`);
    console.log(`  frontend: ${site.frontend}`);
    console.log(`  backend:  ${site.backend}`);
    if (site.artifact) console.log(`  artifact: ${site.artifact}`);
    if (site.computeApp) console.log(`  app:      ${site.computeApp}`);
    console.log(`  memory linkage written to both repos (backend_repo/frontend_repo${site.artifact ? "/artifact" : ""}/site core blocks)`);
  } else if (sub === "list") {
    const sites = listSites(dir);
    if (!sites.length) { console.log("(no sites)"); return; }
    for (const s of sites) {
      console.log(`${s.id.slice(0, 12)}…  ${s.name.padEnd(16)} ${s.frontend} ⇄ ${s.backend}${s.artifact ? `  artifact=${s.artifact}` : ""}${s.computeApp ? `  app=${s.computeApp}` : ""}`);
    }
  } else if (sub === "show") {
    if (!args._[2]) { console.error("usage: sites show <id|name>"); process.exit(2); }
    const site = resolveSite(dir, args._[2]);
    console.log(JSON.stringify(await siteStatus(dir, site.id), null, 2));
  } else if (sub === "remove") {
    if (!args._[2]) { console.error("usage: sites remove <id|name>"); process.exit(2); }
    const site = resolveSite(dir, args._[2]);
    deleteSite(dir, site.id);
    console.log(`removed site ${site.name} (${site.id}) — registry entry only; repos, app, and memory untouched`);
  } else { console.error("usage: sites list|show|add|remove"); process.exit(2); }
}

// ---------------------------------------------------------------- workspaces (member repos + linked sites, one owner)

function oneOrUndef(v) {
  return v === undefined ? undefined : [String(v)];
}

async function cmdWorkspaces(args) {
  const sub = args._[1];
  const dir = dirOf(args);
  ensureStateDir(dir);
  if (sub === "add") {
    // Works purely on local state (registry + repo memory + git), like
    // `sites add` — no daemon needed. Memory linkage is written on create.
    const owner = String(need(args, "owner"));
    // --parent takes an id or slug, resolved within the new workspace's
    // owner (the lib enforces existence + same-owner on the id).
    const parent = args.parent
      ? resolveWorkspace(dir, String(args.parent), { owner })
      : null;
    const ws = createWorkspace(dir, {
      owner,
      slug: String(need(args, "slug")),
      name: String(need(args, "name")),
      description: args.description ? String(args.description) : undefined,
      repos: csv(args.repos),
      siteIds: csv(args.sites),
      parentId: parent ? parent.id : undefined,
      actor: "cli",
    });
    console.log(`workspace ${ws.owner}/${ws.slug} (${ws.id}) — ${ws.name}`);
    if (ws.parentId) console.log(`  parent: ${ws.parentId}`);
    for (const r of ws.repos) console.log(`  repo: ${r}`);
    for (const s of ws.siteIds) console.log(`  site: ${s}`);
    console.log(`  memory linkage written to member repos (workspace core block)`);
  } else if (sub === "list") {
    const all = listWorkspaces(dir, { owner: args.owner ? String(args.owner) : undefined });
    if (!all.length) { console.log("(no workspaces)"); return; }
    for (const w of all) {
      console.log(`${w.id.slice(0, 12)}…  ${w.owner}/${w.slug.padEnd(16)} ${w.name}  repos=${w.repos.length} sites=${w.siteIds.length}${w.parentId ? ` parent=${w.parentId.slice(0, 12)}…` : ""}`);
    }
  } else if (sub === "tree") {
    const roots = workspaceTree(dir, { owner: args.owner ? String(args.owner) : undefined });
    if (!roots.length) { console.log("(no workspaces)"); return; }
    const printNode = (w, depth) => {
      console.log(`${"  ".repeat(depth)}${w.owner}/${w.slug} — ${w.name} (${w.id})  repos=${w.repos.length} sites=${w.siteIds.length}`);
      for (const c of w.children) printNode(c, depth + 1);
    };
    for (const r of roots) printNode(r, 0);
  } else if (sub === "show") {
    if (!args._[2]) { console.error("usage: workspaces show <id|slug>"); process.exit(2); }
    const ws = resolveWorkspace(dir, args._[2], { owner: args.owner ? String(args.owner) : undefined });
    console.log(JSON.stringify(workspaceStatus(dir, ws.id), null, 2));
  } else if (sub === "update") {
    if (!args._[2]) { console.error("usage: workspaces update <id|slug> [--name N] [--description D] [--add-repo O/R] [--remove-repo O/R] [--link-site ID] [--unlink-site ID] [--parent ID|SLUG] [--no-parent]"); process.exit(2); }
    if (args.parent && args["no-parent"]) { console.error("usage: --parent and --no-parent are mutually exclusive"); process.exit(2); }
    const ws = resolveWorkspace(dir, args._[2], { owner: args.owner ? String(args.owner) : undefined });
    const patch = {
      name: args.name ? String(args.name) : undefined,
      description: args.description !== undefined ? String(args.description) : undefined,
      addRepos: oneOrUndef(args["add-repo"]),
      removeRepos: oneOrUndef(args["remove-repo"]),
      linkSites: oneOrUndef(args["link-site"]),
      unlinkSites: oneOrUndef(args["unlink-site"]),
    };
    // --parent resolves within the workspace's owner; --no-parent
    // clears. Neither flag = parent untouched (key stays absent).
    if (args.parent) {
      patch.setParent = resolveWorkspace(dir, String(args.parent), { owner: ws.owner }).id;
    } else if (args["no-parent"]) {
      patch.setParent = null;
    }
    const next = updateWorkspace(dir, ws.id, patch, { actor: "cli" });
    console.log(`workspace ${next.owner}/${next.slug} (${next.id}) updated`);
    console.log(`  parent: ${next.parentId || "(root)"}`);
    for (const r of next.repos) console.log(`  repo: ${r}`);
    for (const s of next.siteIds) console.log(`  site: ${s}`);
  } else if (sub === "remove") {
    if (!args._[2]) { console.error("usage: workspaces remove <id|slug> --confirm <slug>"); process.exit(2); }
    const ws = resolveWorkspace(dir, args._[2], { owner: args.owner ? String(args.owner) : undefined });
    deleteWorkspace(dir, ws.id, { confirm: args.confirm ? String(args.confirm) : undefined });
    console.log(`removed workspace ${ws.owner}/${ws.slug} (${ws.id}) — registry entry only; repos, sites, and memory untouched; children reparented to its parent`);
  } else { console.error("usage: workspaces list|tree|show|add|update|remove"); process.exit(2); }
}

// ---------------------------------------------------------------- compute (serverless)

function readCode(args) {
  if (args["code-file"]) return readFileSync(resolve(String(args["code-file"])), "utf8");
  return need(args, "code");
}

async function cmdCompute(args) {
  const sub = args._[1];
  const dir = dirOf(args);
  ensureStateDir(dir);
  if (sub === "invoke") {
    const body = {
      code: readCode(args),
      name: args.name,
      timeoutMs: args.timeout ? Number(args.timeout) : undefined,
      waitMs: args.wait ? Number(args.wait) : undefined,
      memoryMB: args.memory ? Number(args.memory) : undefined,
      network: args.network ? true : undefined,
      retries: args.retries ? Number(args.retries) : undefined,
    };
    if (args.args) body.args = JSON.parse(String(args.args));
    const r = await apiCall(dir, "POST", "/v1/compute/invoke", body);
    if (r.status === "done") {
      console.log(`done ok=${r.ok} (${r.durationMs}ms)`);
      if (r.ok) console.log(JSON.stringify(r.result, null, 2));
      else console.log(`error: ${r.error}`);
      if (r.logs && r.logs.length) console.log(`logs:\n${r.logs.join("\n")}`);
      if (r.metrics) console.log(`metrics: wall=${r.metrics.wallMs}ms cpu=${r.metrics.cpuMs}ms rss=${Math.round((r.metrics.peakRssBytes || 0) / 1048576)}MB`);
      if (r.billing) console.log(`billing: ${r.billing.gbSeconds} GB-s (${r.billing.billedMs}ms @ ${r.billing.memoryMB}MB)`);
      process.exit(r.ok ? 0 : 1);
    }
    console.log(`${r.invocationId} ${r.status} (job ${r.jobId})`);
  } else if (sub === "invocation") {
    const r = await apiCall(dir, "GET", `/v1/compute/invocations/${need(args, "id")}`);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.status === "done" && r.ok === false ? 1 : 0);
  } else if (sub === "map") {
    const body = {
      code: readCode(args),
      items: JSON.parse(need(args, "items")),
      name: args.name,
      timeoutMs: args.timeout ? Number(args.timeout) : undefined,
      memoryMB: args.memory ? Number(args.memory) : undefined,
      network: args.network ? true : undefined,
      retries: args.retries ? Number(args.retries) : undefined,
    };
    const r = await apiCall(dir, "POST", "/v1/compute/map", body);
    console.log(`${r.mapId}  ${r.count} items`);
    if (args.wait) {
      const t0 = Date.now();
      const waitMs = Number(args.wait) || 300000;
      for (;;) {
        const m = await apiCall(dir, "GET", `/v1/compute/map/${r.mapId}`);
        const pending = (m.counts.pending || 0) + (m.counts.assigned || 0);
        if (!pending) {
          for (const x of m.results) {
            console.log(`${x.status} ${x.ok === false ? "ok=false " : ""}${JSON.stringify(x.result)}${x.error ? ` ERROR: ${x.error}` : ""}`);
          }
          process.exit(m.results.some((x) => x.ok === false) ? 1 : 0);
        }
        if (Date.now() - t0 > waitMs) { console.error("map wait timed out"); process.exit(1); }
        await new Promise((rr) => setTimeout(rr, 1500));
      }
    }
  } else if (sub === "map-status") {
    const r = await apiCall(dir, "GET", `/v1/compute/map/${need(args, "id")}`);
    console.log(JSON.stringify(r.counts));
  } else if (sub === "deploy") {
    const body = {
      name: need(args, "name"),
      repo: need(args, "repo"),
      command: need(args, "command"),
      args: args.args ? JSON.parse(String(args.args)) : undefined,
      port: args.port ? Number(args.port) : undefined,
      public: args.public ? true : undefined, // Caffeine-style: public app gets a preview URL
    };
    const r = await apiCall(dir, "POST", "/v1/compute/apps", body);
    console.log(`deployed ${r.name} -> app ${r.appId.slice(0, 12)}… (${r.status})`);
    if (r.previewUrl) console.log(`  preview: ${r.previewUrl}`);
    else if (r.preview && r.preview.note) console.log(`  preview: not enabled (${r.preview.note})`);
  } else if (sub === "apps") {
    const r = await apiCall(dir, "GET", "/v1/compute/apps");
    if (!r.apps.length) { console.log("(no apps)"); return; }
    for (const a of r.apps) console.log(`${a.appId.slice(0, 12)}…  ${a.status.padEnd(8)} ${a.name}  ${a.command}${a.port ? ` :${a.port}` : ""}${a.ready === false ? "  (port not accepting)" : ""}${a.previewUrl ? `\n  preview: ${a.previewUrl}` : ""}`);
  } else if (sub === "preview") {
    const app = need(args, "app");
    if (args.enable) {
      const r = await apiCall(dir, "POST", `/v1/compute/apps/${app}/preview`);
      console.log(r.previewUrl ? `preview enabled: ${r.previewUrl}` : `preview requested (tunnel pending: ${r.preview.note || "reconciling"})`);
    } else if (args.disable) {
      await apiCall(dir, "DELETE", `/v1/compute/apps/${app}/preview`);
      console.log("preview disabled");
    } else {
      // --show (default)
      const r = await apiCall(dir, "GET", `/v1/compute/apps/${app}`);
      const p = r.preview || {};
      console.log(`app:     ${r.name} (${r.appId.slice(0, 12)}…)`);
      console.log(`preview: ${p.enabled ? "enabled" : "disabled"}`);
      if (p.url) console.log(`url:     ${p.url}`);
      if (p.relayPort) console.log(`relay:   127.0.0.1:${p.relayPort} -> 127.0.0.1:${r.port}`);
      if (p.note) console.log(`note:    ${p.note}`);
    }
  } else if (sub === "app-status") {
    const r = await apiCall(dir, "GET", `/v1/compute/apps/${need(args, "app")}`);
    console.log(JSON.stringify(r, null, 2));
  } else if (sub === "logs") {
    const tail = args.tail ? Number(args.tail) : 100;
    const r = await apiCall(dir, "GET", `/v1/compute/apps/${need(args, "app")}/logs?tail=${tail}`);
    console.log(r.log);
  } else if (sub === "undeploy") {
    await apiCall(dir, "DELETE", `/v1/compute/apps/${need(args, "app")}`);
    console.log("undeployed");
  } else if (sub === "capacity") {
    const r = await apiCall(dir, "GET", "/v1/compute/capacity");
    console.log(JSON.stringify(r, null, 2));
  } else {
    console.error("usage: compute invoke|invocation|map|map-status|deploy|apps|app-status|logs|undeploy|capacity|preview");
    process.exit(2);
  }
}

// ---------------------------------------------------------------- vc (virtual computers)

async function vcResolve(dir, ref) {
  if (!ref) { console.error("missing computer <id|name>"); process.exit(2); }
  if (/^vc_[0-9a-f]{12}$/.test(ref)) return ref;
  const { computers } = await apiCall(dir, "GET", "/v1/vcomputers");
  const c = computers.find((x) => x.name === ref);
  if (!c) throw new Error(`no virtual computer named ${ref}`);
  return c.id;
}

function vcLine(c) {
  const ho = c.control === "owner" ? `  HANDED OFF (${c.handoff.reason})` : "";
  return `${c.id}  ${c.name.padEnd(16)} ${c.backend.padEnd(6)} ${c.status.padEnd(8)} ${c.config.width}x${c.config.height}  ${c.config.cpus}cpu ${c.config.memoryMB}MB${ho}`;
}

async function cmdVc(args) {
  const sub = args._[1];
  const dir = dirOf(args);
  ensureStateDir(dir);
  const num = (k) => (args[k] !== undefined ? Number(args[k]) : undefined);
  if (sub === "create") {
    const c = await apiCall(dir, "POST", "/v1/vcomputers", {
      name: need(args, "name"), backend: args.backend,
      width: num("width"), height: num("height"), cpus: num("cpus"),
      memoryMB: num("memory"), diskMB: num("disk"), idleTimeoutSec: num("idle"),
      browser: args["no-browser"] ? false : undefined, network: args["no-network"] ? false : undefined,
    });
    console.log(vcLine(c));
  } else if (sub === "list") {
    const { computers } = await apiCall(dir, "GET", "/v1/vcomputers");
    if (!computers.length) console.log("(no virtual computers)");
    for (const c of computers) console.log(vcLine(c));
  } else if (sub === "doctor") {
    const d = await apiCall(dir, "GET", "/v1/vcomputers/doctor");
    for (const [n, b] of Object.entries(d.backends)) console.log(`backend ${n}: ${b.ok ? "ok" : "unavailable"} (${b.isolation})${b.reason ? ` — ${b.reason}` : ""}`);
    for (const c of d.computers) console.log(vcLine(c));
    for (const p of d.problems) console.log(`PROBLEM: ${p}`);
    if (!d.ok) process.exit(1);
  } else if (["show", "start", "stop", "toolcheck", "jobs", "handoff-status"].includes(sub)) {
    const id = await vcResolve(dir, args._[2]);
    const r = sub === "show" ? await apiCall(dir, "GET", `/v1/vcomputers/${id}`)
      : sub === "toolcheck" ? await apiCall(dir, "GET", `/v1/vcomputers/${id}/toolcheck`)
      : sub === "jobs" ? await apiCall(dir, "GET", `/v1/vcomputers/${id}/jobs`)
      : sub === "handoff-status" ? await apiCall(dir, "GET", `/v1/vcomputers/${id}/handoff`)
      : await apiCall(dir, "POST", `/v1/vcomputers/${id}/${sub}`);
    if (sub === "toolcheck") { process.stdout.write(r.output); if (!r.ok) process.exit(1); }
    else if (sub === "start" || sub === "stop") console.log(vcLine(r));
    else console.log(JSON.stringify(r, null, 2));
  } else if (sub === "delete") {
    const id = await vcResolve(dir, args._[2]);
    await apiCall(dir, "DELETE", `/v1/vcomputers/${id}${args.purge ? "?purge=true" : ""}`);
    console.log(args.purge ? "deleted (home purged)" : "deleted (home kept)");
  } else if (sub === "exec") {
    const id = await vcResolve(dir, args._[2]);
    const command = args.cmd !== undefined ? String(args.cmd) : args._.slice(3).join(" ");
    const r = await apiCall(dir, "POST", `/v1/vcomputers/${id}/exec`, {
      command, timeoutMs: num("timeout"), background: args.background ? true : undefined,
    });
    if (r.jobId) { console.log(`${r.jobId} running`); return; }
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    if (r.timedOut) console.error(`(timed out after ${r.durationMs}ms)`);
    process.exit(r.exitCode ?? 1);
  } else if (sub === "screenshot") {
    const id = await vcResolve(dir, args._[2]);
    const r = await apiCall(dir, "GET", `/v1/vcomputers/${id}/screenshot`);
    const out = String(need(args, "out"));
    writeFileSync(out, Buffer.from(r.png, "base64"));
    console.log(`${out} (${r.width}x${r.height})`);
  } else if (sub === "input") {
    const id = await vcResolve(dir, args._[2]);
    console.log(JSON.stringify(await apiCall(dir, "POST", `/v1/vcomputers/${id}/input`, JSON.parse(String(need(args, "json"))))));
  } else if (sub === "job" || sub === "kill-job") {
    const id = await vcResolve(dir, args._[2]);
    const jobId = args._[3];
    const r = sub === "job"
      ? await apiCall(dir, "GET", `/v1/vcomputers/${id}/jobs/${jobId}${args.tail ? `?tail=${Number(args.tail)}` : ""}`)
      : await apiCall(dir, "POST", `/v1/vcomputers/${id}/jobs/${jobId}/kill`);
    if (sub === "job") { console.log(`${r.id} ${r.status}${r.exitCode !== null ? ` exit=${r.exitCode}` : ""}`); if (r.log) process.stdout.write(r.log); }
    else console.log(r.ok ? "killed" : "kill failed");
  } else if (sub === "handoff") {
    const id = await vcResolve(dir, args._[2]);
    const r = await apiCall(dir, "POST", `/v1/vcomputers/${id}/handoff`, {
      reason: need(args, "reason"), instructions: args.instructions, timeoutSec: num("timeout"),
    });
    console.log(`hand-off ${r.handoff.id} open until ${new Date(r.handoff.expiresAt).toISOString()}`);
    console.log(`owner link (shown once): ${r.url}`);
    if (args.wait) {
      for (;;) {
        const s = await apiCall(dir, "GET", `/v1/vcomputers/${id}/handoff?waitMs=60000`);
        if (s.control === "agent") { console.log(`hand-off ${s.handoff.state}${s.handoff.outcome ? ` (${s.handoff.outcome})` : ""}`); break; }
      }
    }
  } else if (sub === "cancel-handoff") {
    const id = await vcResolve(dir, args._[2]);
    const r = await apiCall(dir, "DELETE", `/v1/vcomputers/${id}/handoff`);
    console.log(`hand-off ${r.handoff.id} ${r.handoff.state}`);
  } else {
    console.error("usage: vc create|list|show|start|stop|delete|exec|screenshot|input|jobs|job|kill-job|handoff|handoff-status|cancel-handoff|toolcheck|doctor");
    process.exit(2);
  }
}


// ---------------------------------------------------------------- agent transfer


function txNetOpts(args) {
  const o = {
    transport: args.transport ? String(args.transport) : "tcp",
    via: args.via ? String(args.via) : undefined,
    token: args.token ? String(args.token) : undefined,
    rendezvous: args.rendezvous ? String(args.rendezvous) : undefined,
    forceRelay: !!args["force-relay"],
  };
  for (const k of Object.keys(o)) if (o[k] === undefined || o[k] === false) delete o[k];
  return o;
}

function txKeypair(args, dir, T) {
  return args.keypair ? T.loadKeypairFile(resolve(String(args.keypair))) : T.loadIdentity(dir);
}

function parseHostPort(v, what) {
  const m = /^(.*):(\d+)$/.exec(String(v || ""));
  if (!m) { console.error(`${what} must be HOST:PORT`); process.exit(2); }
  return { host: m[1].replace(/^\[|\]$/g, "") || "127.0.0.1", port: Number(m[2]) };
}

function fmtBytes(n) {
  const u = ["B", "KiB", "MiB", "GiB", "TiB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

async function cmdRecv(args) {
  const T = await import("./lib/transfer.mjs");
  const dir = dirOf(args);
  const keypair = txKeypair(args, dir, T);
  const trust = args.trust ? csv(args.trust) : undefined;
  let finish;
  const done = new Promise((r) => { finish = r; });
  const opts = {
    host: args.host ? String(args.host) : "127.0.0.1",
    port: args.port ? Number(args.port) : 0,
    keypair, trust, verifyFile: !!args.verify, overwrite: !!args.overwrite,
    encrypt: !args.insecure,
    ...txNetOpts(args),
    onComplete: async (r) => {
      if (args.extract && !args.vc && r.name.endsWith(".tar")) r.extracted = await T.extractTar(r.path, dirname(r.path));
      setImmediate(() => {
        console.log(JSON.stringify({ event: "received", ...r }));
        if (args.once) finish();
      });
    },
  };
  const rx = args.vc
    ? await T.receiveIntoComputer(dir, String(args.vc), { ...opts, subdir: args.subdir ? String(args.subdir) : "inbox", extract: !!args.extract })
    : await T.startReceiver({ ...opts, outDir: resolve(String(args.out || ".")) });
  console.log(JSON.stringify({ event: "listening", address: `${rx.host}:${rx.port}`, publicKey: rx.publicKey, outDir: rx.outDir }));
  process.on("SIGINT", () => finish());
  process.on("SIGTERM", () => finish());
  await done;
  await rx.close();
}

async function cmdSend(args) {
  const T = await import("./lib/transfer.mjs");
  const dir = dirOf(args);
  const path = args._[1];
  if (!path) { console.error("usage: swarm.mjs send <path> --to HOST:PORT"); process.exit(2); }
  const { host, port } = parseHostPort(need(args, "to"), "--to");
  const opts = {
    host, port, keypair: txKeypair(args, dir, T),
    expectReceiver: args.expect ? String(args.expect) : undefined,
    streams: args.streams ? Number(args.streams) : 8,
    chunkSize: args["chunk-kb"] ? Number(args["chunk-kb"]) * 1024 : undefined,
    dataShards: args.data !== undefined ? Number(args.data) : undefined,
    parityShards: args.parity !== undefined ? Number(args.parity) : undefined,
    encrypt: !args.insecure,
    ...txNetOpts(args),
  };
  for (const k of Object.keys(opts)) if (opts[k] === undefined) delete opts[k];
  const r = args["from-vc"]
    ? await T.sendFromComputer(dir, String(args["from-vc"]), String(path), opts)
    : await T.sendPath(resolve(String(path)), opts);
  if (args.json) { console.log(JSON.stringify(r)); return; }
  console.log(`sent ${r.name} (${fmtBytes(r.bytes)}) to ${r.receiver}`);
  console.log(`  manifest ${r.id}`);
  console.log(`  ${r.transferSeconds.toFixed(2)}s on the wire, ${r.throughputMBps.toFixed(1)} MiB/s over ${r.streams} ${r.transport} streams` +
    ` (hash pass ${r.hashSeconds.toFixed(2)}s)`);
  if (r.skippedStripes) console.log(`  resumed: ${r.skippedStripes}/${r.stripes} stripes were already there`);
  if (r.repairRounds) console.log(`  repair rounds: ${r.repairRounds}`);
  console.log(`  receiver path: ${r.result.homePath || r.result.path}`);
}

async function cmdTransfer(args) {
  const T = await import("./lib/transfer.mjs");
  const dir = dirOf(args);
  const sub = args._[1];
  if (sub === "identity") {
    const kp = txKeypair(args, dir, T);
    console.log(JSON.stringify({ publicKey: kp.publicKey, keypairFile: args.keypair ? resolve(String(args.keypair)) : T.identityPath(dir) }));
  } else if (sub === "ping") {
    const { host, port } = parseHostPort(need(args, "to"), "--to");
    console.log(JSON.stringify(await T.pingLatency({ host, port, count: args.count ? Number(args.count) : 200, keypair: txKeypair(args, dir, T), encrypt: !args.insecure })));
  } else if (sub === "receipt") {
    const id = String(need(args, "manifest-id"));
    const kp = txKeypair(args, dir, T);
    if (args.submit) {
      const rpcUrl = String(need(args, "rpc"));
      const fn = args.confirm ? T.submitAndConfirmMemoReceipt : T.submitMemoReceipt;
      console.log(JSON.stringify(await fn({ rpcUrl, keypair: kp, manifestId: id })));
    } else {
      const bh = args.blockhash ? String(args.blockhash) : "11111111111111111111111111111111";
      console.log(JSON.stringify({ ...T.buildMemoReceipt({ keypair: kp, manifestId: id, recentBlockhash: bh }), submitted: false,
        note: args.blockhash ? undefined : "placeholder blockhash: offline receipt only; pass --blockhash or --submit --rpc <devnet|localhost>" }));
    }
  } else if (sub === "relay") {
    const r = await T.startRelay({ host: args.host ? String(args.host) : "127.0.0.1", port: args.port ? Number(args.port) : 0 });
    console.log(JSON.stringify({ event: "relay-listening", address: `${r.host}:${r.port}` }));
    await new Promise((finish) => { process.on("SIGINT", finish); process.on("SIGTERM", finish); });
    await r.close();
  } else if (sub === "tree") {
    const path = args._[2];
    if (!path) { console.error("usage: swarm.mjs transfer tree <path> --to HOST:PORT@PUBKEY,HOST:PORT@PUBKEY [--fanout N]"); process.exit(2); }
    const targets = csv(need(args, "to")).map((spec) => {
      const at = String(spec).lastIndexOf("@");
      if (at < 0) { console.error("each --to entry must be HOST:PORT@PUBKEY"); process.exit(2); }
      const { host, port } = parseHostPort(spec.slice(0, at), "--to");
      return { host, port, publicKey: spec.slice(at + 1) };
    });
    const r = await T.sendTree(resolve(String(path)), targets, {
      keypair: txKeypair(args, dir, T), fanout: args.fanout ? Number(args.fanout) : 2,
      encrypt: !args.insecure, ...txNetOpts(args),
      streams: args.streams ? Number(args.streams) : undefined,
      chunkSize: args["chunk-kb"] ? Number(args["chunk-kb"]) * 1024 : undefined,
    });
    console.log(args.json ? JSON.stringify(r) : `tree-sent ${r.name} to ${r.receivers} receivers in ${r.totalSeconds.toFixed(2)}s (aggregate ${r.throughputMBps.toFixed(1)} MiB/s)`);
  } else {
    console.error("usage: swarm.mjs transfer identity|ping --to HOST:PORT|receipt --manifest-id ID [--blockhash B | --submit --rpc URL]|relay [--host H --port P]|tree <path> --to HOST:PORT@PK,...");
    process.exit(2);
  }
}

// ---------------------------------------------------------------- main

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];
try {
  if (cmd === "init") cmdInit(args);
  else if (cmd === "daemon") await cmdDaemon(args);
  else if (cmd === "doctor") await cmdDoctor(args);
  else if (cmd === "node") await cmdNode(args);
  else if (cmd === "job") await cmdJob(args);
  else if (cmd === "compute") await cmdCompute(args);
  else if (cmd === "vc") await cmdVc(args);
  else if (cmd === "receipts") cmdReceipts(args);
  else if (cmd === "repo") await cmdRepo(args);
  else if (cmd === "promote") await cmdPromote(args);
  else if (cmd === "memory") await cmdMemory(args);
  else if (cmd === "sites") await cmdSites(args);
  else if (cmd === "workspaces") await cmdWorkspaces(args);
  else if (cmd === "send") await cmdSend(args);
  else if (cmd === "recv") await cmdRecv(args);
  else if (cmd === "transfer") await cmdTransfer(args);
  else {
    console.error("usage: swarm.mjs init|daemon|doctor|node|job|compute|vc|receipts|repo|promote|memory|sites|workspaces|send|recv|transfer");
    process.exit(2);
  }
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
