/**
 * Runs the brainOS backend for the gateway: started with the gateway, restarted when it exits (with
 * backoff), and — with keepAcrossRestarts (the default) — left running while the gateway itself
 * restarts, so the apps keep working through a gateway restart or a new OpenClaw release.
 *
 * How the backend outlives a gateway restart:
 *   - it runs in its own process group (detached) and writes to <state>/brainos-api/backend.log
 *     (the supervisor copies new lines into the gateway log), so the gateway exiting breaks no pipe;
 *   - <state>/brainos-api/backend.json records it: { pid, port, entry, supervisorPid, releasedAt };
 *   - when the gateway stops, the supervisor only releases it (releasedAt); the next gateway's
 *     supervisor finds it alive and healthy and takes it back (adopts) instead of starting another;
 *   - a watchdog inside the backend stops it when no gateway has held it for orphanGraceMs
 *     (default 5 minutes), or when a newer backend took its place: it is never left behind.
 * Without keepAcrossRestarts the backend is a plain child again: stopped with the gateway.
 *
 * A separate backend still holding the port (e.g. an old pm2 process) is waited out instead of
 * fought: the backend starts as soon as the port is free.
 */
import { spawn, execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { buildChildEnv, type BrainosApiConfig } from "./config.js";

export type SupervisorLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

export type SupervisorState = "stopped" | "waiting-port" | "starting" | "running" | "backoff";

export type SupervisorStatus = {
  state: SupervisorState;
  pid: number | null;
  port: number;
  backendDir: string;
  startedAt: string | null;
  restarts: number;
  lastExit: { code: number | null; signal: string | null; at: string } | null;
  /** This gateway took over a backend that was already running (kept across a restart). */
  adopted: boolean;
  keepAcrossRestarts: boolean;
};

/** <state>/brainos-api/backend.json */
export type BackendRecord = {
  pid: number;
  port: number;
  entry: string;
  startedAt: string;
  supervisorPid: number;
  releasedAt: string | null;
};

type SupervisorOptions = {
  stateDir: string;
  logger: SupervisorLogger;
  /** Test hooks. */
  portCheckMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  stopGraceMs?: number;
  pidCheckMs?: number;
  logPollMs?: number;
};

// Loaded with `node -r` before the backend. It stops the backend when a newer one took its record,
// or when no live gateway has held it for BRAINOS_API_GRACE_MS (0: as soon as the gateway is gone).
const WATCHDOG = `"use strict";
const fs = require("fs");
const file = process.env.BRAINOS_API_RECORD;
const grace = Number(process.env.BRAINOS_API_GRACE_MS) || 0;
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === "EPERM"); } };
let orphanSince = null;
const timer = setInterval(() => {
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  if (rec && rec.pid && rec.pid !== process.pid) { console.error("[brainos-api] a newer backend took over; stopping"); process.exit(0); }
  if (rec && !rec.releasedAt && alive(rec.supervisorPid)) { orphanSince = null; return; }
  if (orphanSince === null) orphanSince = rec && rec.releasedAt ? Date.parse(rec.releasedAt) || Date.now() : Date.now();
  if (Date.now() - orphanSince >= grace) { console.error("[brainos-api] no gateway took this backend back; stopping"); process.exit(0); }
}, 2000);
timer.unref();
`;

const MAX_LOG_BYTES = 20 * 1024 * 1024;

export function isPortBusy(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (busy: boolean) => {
      socket.destroy();
      resolve(busy);
    };
    socket.setTimeout(timeoutMs, () => done(true));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export function isAlive(pid: number | null | undefined): boolean {
  if (!pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function rssMb(pid: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile("ps", ["-o", "rss=", "-p", String(pid)], { timeout: 5000 }, (err, stdout) => {
      const kb = Number.parseInt(String(stdout).trim(), 10);
      resolve(err || !Number.isFinite(kb) ? null : kb / 1024);
    });
  });
}

export function createSupervisor(cfg: BrainosApiConfig, opts: SupervisorOptions) {
  const { logger } = opts;
  const portCheckMs = opts.portCheckMs ?? 10_000;
  const minBackoffMs = opts.minBackoffMs ?? 1000;
  const maxBackoffMs = opts.maxBackoffMs ?? 30_000;
  const stopGraceMs = opts.stopGraceMs ?? 10_000;
  const pidCheckMs = opts.pidCheckMs ?? 2000;
  const logPollMs = opts.logPollMs ?? 1000;
  const keep = cfg.keepAcrossRestarts !== false;

  let state: SupervisorState = "stopped";
  let child: ChildProcess | null = null;
  let adoptedPid: number | null = null;
  let timer: NodeJS.Timeout | null = null;
  let memoryTimer: NodeJS.Timeout | null = null;
  let pidTimer: NodeJS.Timeout | null = null;
  let logTimer: NodeJS.Timeout | null = null;
  let logOffset = 0;
  let active = false;
  let startedAt = 0;
  let restarts = 0;
  let quickExits = 0;
  let lastExit: SupervisorStatus["lastExit"] = null;
  let warnedPort = false;

  const dir = path.join(opts.stateDir, "brainos-api");
  const watchdogPath = path.join(dir, "watchdog.cjs");
  const recordPath = path.join(dir, "backend.json");
  const logPath = path.join(dir, "backend.log");
  const entry = path.resolve(cfg.backendDir, cfg.entry);

  const currentPid = (): number | null => child?.pid ?? adoptedPid;

  const readRecord = (): BackendRecord | null => {
    try {
      return JSON.parse(fs.readFileSync(recordPath, "utf8")) as BackendRecord;
    } catch {
      return null;
    }
  };
  const writeRecord = (rec: BackendRecord | null) => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (!rec) {
        fs.rmSync(recordPath, { force: true });
        return;
      }
      const tmp = `${recordPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(rec));
      fs.renameSync(tmp, recordPath);
    } catch (err) {
      logger.warn(`brainOS API: could not write ${recordPath}: ${(err as Error).message}`);
    }
  };

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const clearWatchers = () => {
    for (const t of [memoryTimer, pidTimer, logTimer]) {
      if (t) {
        clearInterval(t);
      }
    }
    memoryTimer = pidTimer = logTimer = null;
  };

  const schedule = (ms: number, next: SupervisorState) => {
    clearTimer();
    state = next;
    timer = setTimeout(() => {
      timer = null;
      void launch();
    }, ms);
    timer.unref?.();
  };

  const forward = (line: string) => {
    if (line.trim()) {
      logger.info(line.length > 2000 ? `${line.slice(0, 2000)}…` : line);
    }
  };
  const pipeLines = (stream: NodeJS.ReadableStream | null, log: (line: string) => void) => {
    if (stream) {
      createInterface({ input: stream }).on("line", log);
    }
  };

  // The backend writes to its own log file (it must outlive the gateway); copy new lines into the
  // gateway log, from where the file ends now.
  const tailLog = () => {
    try {
      logOffset = fs.statSync(logPath).size;
    } catch {
      logOffset = 0;
    }
    let partial = "";
    logTimer = setInterval(() => {
      let size: number;
      try {
        size = fs.statSync(logPath).size;
      } catch {
        return;
      }
      if (size < logOffset) {
        logOffset = 0;
      }
      if (size === logOffset) {
        return;
      }
      const length = Math.min(size - logOffset, 256 * 1024);
      const buf = Buffer.alloc(length);
      let fd: number | null = null;
      try {
        fd = fs.openSync(logPath, "r");
        fs.readSync(fd, buf, 0, length, logOffset);
      } catch {
        return;
      } finally {
        if (fd !== null) {
          fs.closeSync(fd);
        }
      }
      logOffset += length;
      const lines = (partial + buf.toString("utf8")).split("\n");
      partial = lines.pop() ?? "";
      lines.forEach(forward);
    }, logPollMs);
    logTimer.unref?.();
  };

  const watchMemory = (pid: number) => {
    if (!cfg.maxMemoryMb) {
      return;
    }
    memoryTimer = setInterval(() => {
      void rssMb(pid).then((mb) => {
        if (mb !== null && mb > cfg.maxMemoryMb! && currentPid() === pid) {
          logger.warn(
            `brainOS API uses ${Math.round(mb)} MB (limit ${cfg.maxMemoryMb} MB); restarting it`,
          );
          try {
            process.kill(pid, "SIGTERM");
          } catch {}
        }
      });
    }, 30_000);
    memoryTimer.unref?.();
  };

  const exited = (code: number | null, signal: string | null) => {
    clearWatchers();
    child = null;
    adoptedPid = null;
    lastExit = { code, signal, at: new Date().toISOString() };
    if (!active) {
      state = "stopped";
      return;
    }
    const ranMs = Date.now() - startedAt;
    quickExits = ranMs > 60_000 ? 0 : quickExits + 1;
    const delay = Math.min(maxBackoffMs, minBackoffMs * 2 ** Math.max(0, quickExits - 1));
    restarts += 1;
    logger.warn(
      `brainOS API exited (${signal ?? `code ${code}`}); restarting in ${Math.round(delay / 1000)}s`,
    );
    schedule(delay, "backoff");
  };

  /** A backend left running by the previous gateway: take it back when it is ours and healthy. */
  async function adopt(): Promise<boolean> {
    const rec = readRecord();
    if (!keep || !rec || !isAlive(rec.pid)) {
      return false;
    }
    if (rec.entry !== entry || rec.port !== cfg.port || !(await isPortBusy(cfg.host, cfg.port))) {
      logger.warn(
        `brainOS API: the backend left running (pid ${rec.pid}) does not match; replacing it`,
      );
      await killPid(rec.pid);
      return false;
    }
    adoptedPid = rec.pid;
    startedAt = Date.parse(rec.startedAt) || Date.now();
    state = "running";
    writeRecord({ ...rec, supervisorPid: process.pid, releasedAt: null });
    logger.info(
      `brainOS API taken back (pid ${rec.pid}, port ${cfg.port}): it kept running through the restart`,
    );
    pidTimer = setInterval(() => {
      if (adoptedPid === rec.pid && !isAlive(rec.pid)) {
        exited(null, null);
      }
    }, pidCheckMs);
    pidTimer.unref?.();
    if (keep) {
      tailLog();
    }
    watchMemory(rec.pid);
    return true;
  }

  async function launch(): Promise<void> {
    if (!active || currentPid()) {
      return;
    }
    if (!fs.existsSync(entry)) {
      logger.error(
        `brainOS API: ${entry} not found; check plugins.entries.brainos-api.config.backendDir`,
      );
      schedule(portCheckMs, "waiting-port");
      return;
    }
    if (await isPortBusy(cfg.host, cfg.port)) {
      if (!warnedPort) {
        logger.warn(
          `brainOS API: port ${cfg.port} is in use (another brainOS backend still running?); starting as soon as it is free`,
        );
        warnedPort = true;
      }
      schedule(portCheckMs, "waiting-port");
      return;
    }
    if (!active || currentPid()) {
      return;
    }
    warnedPort = false;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(watchdogPath, WATCHDOG);
    let out: number | "pipe" = "pipe";
    if (keep) {
      try {
        if (fs.statSync(logPath).size > MAX_LOG_BYTES) {
          fs.renameSync(logPath, `${logPath}.1`);
        }
      } catch {}
      out = fs.openSync(logPath, "a");
    }
    state = "starting";
    startedAt = Date.now();
    const proc = spawn(cfg.nodePath, ["-r", watchdogPath, entry], {
      cwd: cfg.backendDir,
      env: {
        ...buildChildEnv(cfg, process.env, process.pid),
        BRAINOS_API_RECORD: recordPath,
        BRAINOS_API_GRACE_MS: String(keep ? cfg.orphanGraceMs : 0),
      },
      stdio: ["ignore", out, out],
      // Its own process group: a gateway that stops or restarts takes nothing down with it.
      detached: keep,
    });
    if (typeof out === "number") {
      fs.closeSync(out);
    }
    child = proc;
    if (proc.pid) {
      writeRecord({
        pid: proc.pid,
        port: cfg.port,
        entry,
        startedAt: new Date(startedAt).toISOString(),
        supervisorPid: process.pid,
        releasedAt: null,
      });
    }
    if (keep) {
      proc.unref();
      tailLog();
    } else {
      pipeLines(proc.stdout, forward);
      pipeLines(proc.stderr, (line) => line.trim() && logger.warn(line));
    }
    proc.once("spawn", () => {
      if (child === proc) {
        state = "running";
        logger.info(`brainOS API started (pid ${proc.pid}, port ${cfg.port})`);
        if (proc.pid) {
          watchMemory(proc.pid);
        }
      }
    });
    proc.once("error", (err) => logger.error(`brainOS API could not start: ${err.message}`));
    proc.once("close", (code, signal) => {
      if (child === proc) {
        exited(code, signal);
      }
    });
  }

  /** Stops a backend by pid: SIGTERM, then SIGKILL after stopGraceMs. */
  function killPid(pid: number): Promise<void> {
    if (!isAlive(pid)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const started = Date.now();
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        resolve();
        return;
      }
      const poll = setInterval(() => {
        if (!isAlive(pid)) {
          clearInterval(poll);
          resolve();
        } else if (Date.now() - started > stopGraceMs) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }, 100);
    });
  }

  const killCurrent = async (): Promise<void> => {
    const proc = child;
    const pid = currentPid();
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => proc.kill("SIGKILL"), stopGraceMs);
        force.unref?.();
        proc.once("close", () => {
          clearTimeout(force);
          resolve();
        });
        proc.kill("SIGTERM");
      });
    } else if (pid) {
      await killPid(pid);
    }
    clearWatchers();
    child = null;
    adoptedPid = null;
  };

  return {
    start(): void {
      if (active) {
        return;
      }
      active = true;
      state = "starting";
      void adopt().then((taken) => {
        if (!taken) {
          void launch();
        }
      });
    },
    /**
     * The gateway is stopping or restarting. With keepAcrossRestarts the backend keeps running and the
     * next gateway takes it back; otherwise it stops with the gateway.
     */
    async release(): Promise<void> {
      if (!keep) {
        await this.stop();
        return;
      }
      active = false;
      clearTimer();
      clearWatchers();
      const rec = readRecord();
      const pid = currentPid();
      if (rec && pid && rec.pid === pid) {
        writeRecord({ ...rec, releasedAt: new Date().toISOString() });
        logger.info(`brainOS API left running (pid ${pid}) for the next gateway`);
      }
      child = null;
      adoptedPid = null;
      state = "stopped";
    },
    /** Stops the backend (maintenance, or the plugin turned off). */
    async stop(): Promise<void> {
      active = false;
      clearTimer();
      await killCurrent();
      writeRecord(null);
      state = "stopped";
    },
    /** Restart only the backend (a new backend release); the gateway keeps running. */
    async restart(): Promise<SupervisorStatus> {
      clearTimer();
      active = false;
      await killCurrent();
      active = true;
      quickExits = 0;
      restarts += 1;
      await launch();
      return this.status();
    },
    status(): SupervisorStatus {
      return {
        state,
        pid: currentPid(),
        port: cfg.port,
        backendDir: cfg.backendDir,
        startedAt: startedAt ? new Date(startedAt).toISOString() : null,
        restarts,
        lastExit,
        adopted: adoptedPid !== null,
        keepAcrossRestarts: keep,
      };
    },
  };
}

export type Supervisor = ReturnType<typeof createSupervisor>;
