/**
 * Runs the brainOS backend as a child of the gateway: started with the gateway, restarted when it
 * exits (with backoff), stopped with the gateway, and never left behind (a watchdog in the child
 * exits when the gateway is gone). A separate backend still holding the port (e.g. the old pm2
 * process) is waited out instead of fought: the child starts as soon as the port is free.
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
};

type SupervisorOptions = {
  stateDir: string;
  logger: SupervisorLogger;
  /** Test hooks. */
  portCheckMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  stopGraceMs?: number;
};

// Loaded with `node -r` before the backend: exits when the gateway process is gone.
const WATCHDOG = `"use strict";
const parent = Number(process.env.BRAINOS_API_PARENT_PID) || process.ppid;
const timer = setInterval(() => {
  let alive = process.ppid === parent;
  if (alive) { try { process.kill(parent, 0); } catch (e) { alive = e && e.code === "EPERM"; } }
  if (!alive) { console.error("[brainos-api] gateway is gone; stopping"); process.exit(0); }
}, 2000);
timer.unref();
`;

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

  let state: SupervisorState = "stopped";
  let child: ChildProcess | null = null;
  let timer: NodeJS.Timeout | null = null;
  let memoryTimer: NodeJS.Timeout | null = null;
  let active = false;
  let startedAt = 0;
  let restarts = 0;
  let quickExits = 0;
  let lastExit: SupervisorStatus["lastExit"] = null;
  let warnedPort = false;

  const watchdogPath = path.join(opts.stateDir, "brainos-api", "watchdog.cjs");

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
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

  const pipeLines = (stream: NodeJS.ReadableStream | null, log: (line: string) => void) => {
    if (!stream) {
      return;
    }
    createInterface({ input: stream }).on("line", (line) => {
      if (line.trim()) {
        log(line.length > 2000 ? `${line.slice(0, 2000)}…` : line);
      }
    });
  };

  const watchMemory = (proc: ChildProcess) => {
    if (!cfg.maxMemoryMb || !proc.pid) {
      return;
    }
    const pid = proc.pid;
    memoryTimer = setInterval(() => {
      void rssMb(pid).then((mb) => {
        if (mb !== null && mb > cfg.maxMemoryMb! && child === proc) {
          logger.warn(
            `brainOS API uses ${Math.round(mb)} MB (limit ${cfg.maxMemoryMb} MB); restarting it`,
          );
          proc.kill("SIGTERM");
        }
      });
    }, 30_000);
    memoryTimer.unref?.();
  };

  async function launch(): Promise<void> {
    if (!active || child) {
      return;
    }
    const entry = path.resolve(cfg.backendDir, cfg.entry);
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
    if (!active || child) {
      return;
    }
    warnedPort = false;
    fs.mkdirSync(path.dirname(watchdogPath), { recursive: true });
    fs.writeFileSync(watchdogPath, WATCHDOG);
    state = "starting";
    startedAt = Date.now();
    const proc = spawn(cfg.nodePath, ["-r", watchdogPath, entry], {
      cwd: cfg.backendDir,
      env: buildChildEnv(cfg, process.env, process.pid),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;
    pipeLines(proc.stdout, (line) => logger.info(line));
    pipeLines(proc.stderr, (line) => logger.warn(line));
    proc.once("spawn", () => {
      if (child === proc) {
        state = "running";
        logger.info(`brainOS API started (pid ${proc.pid}, port ${cfg.port})`);
        watchMemory(proc);
      }
    });
    proc.once("error", (err) => logger.error(`brainOS API could not start: ${err.message}`));
    proc.once("close", (code, signal) => {
      if (memoryTimer) {
        clearInterval(memoryTimer);
        memoryTimer = null;
      }
      if (child === proc) {
        child = null;
      }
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
    });
  }

  const killChild = (): Promise<void> => {
    const proc = child;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const force = setTimeout(() => proc.kill("SIGKILL"), stopGraceMs);
      force.unref?.();
      proc.once("close", () => {
        clearTimeout(force);
        resolve();
      });
      proc.kill("SIGTERM");
    });
  };

  return {
    start(): void {
      if (active) {
        return;
      }
      active = true;
      state = "starting";
      void launch();
    },
    async stop(): Promise<void> {
      active = false;
      clearTimer();
      await killChild();
      state = "stopped";
    },
    /** Restart only the backend (a new backend release); the gateway keeps running. */
    async restart(): Promise<SupervisorStatus> {
      clearTimer();
      active = false;
      await killChild();
      active = true;
      quickExits = 0;
      restarts += 1;
      await launch();
      return this.status();
    },
    status(): SupervisorStatus {
      return {
        state,
        pid: child?.pid ?? null,
        port: cfg.port,
        backendDir: cfg.backendDir,
        startedAt: startedAt ? new Date(startedAt).toISOString() : null,
        restarts,
        lastExit,
      };
    },
  };
}

export type Supervisor = ReturnType<typeof createSupervisor>;
