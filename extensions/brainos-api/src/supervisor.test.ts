import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildChildEnv, parseEnvText, resolveBrainosApiConfig } from "./config.js";
import { createSupervisor, isPortBusy, type Supervisor } from "./supervisor.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) {
    await fn();
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

/** A tiny backend: answers /status with its pid and the env it got. */
function backendDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brainos-api-test-"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(
    path.join(dir, "src", "index.js"),
    `require("http").createServer((q, s) => s.end(JSON.stringify({ pid: process.pid, port: process.env.PORT, extra: process.env.EXTRA || null, secret: process.env.GATEWAY_SECRET || null, fromFile: process.env.FROM_FILE || null }))).listen(Number(process.env.PORT), "127.0.0.1", () => console.log("listening"));`,
  );
  fs.writeFileSync(path.join(dir, "extra.env"), "FROM_FILE=yes # comment\n");
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

async function status(port: number): Promise<{
  pid: number;
  port: string;
  extra: string | null;
  secret: string | null;
  fromFile: string | null;
} | null> {
  try {
    return (await (await fetch(`http://127.0.0.1:${port}/status`)).json()) as never;
  } catch {
    return null;
  }
}

function supervise(dir: string, port: number): Supervisor {
  const cfg = resolveBrainosApiConfig({
    backendDir: dir,
    port,
    nodePath: process.execPath,
    env: { EXTRA: "x" },
    envFile: path.join(dir, "extra.env"),
  })!;
  const sup = createSupervisor(cfg, {
    stateDir: dir,
    logger: quiet,
    portCheckMs: 200,
    minBackoffMs: 100,
  });
  cleanups.push(() => sup.stop());
  return sup;
}

describe("brainos-api config", () => {
  it("does nothing without backendDir and refuses a root prefix", () => {
    expect(resolveBrainosApiConfig({})).toBeNull();
    expect(() => resolveBrainosApiConfig({ backendDir: "/x", httpPath: "/" })).toThrow();
    expect(resolveBrainosApiConfig({ backendDir: "/x", httpPath: "api/" })?.httpPath).toBe("/api");
  });

  it("parses env files like dotenv", () => {
    expect(parseEnvText("A=1\n# c\nexport B=\"two\\nlines\"\nC='q' \nD=x # note\n")).toEqual({
      A: "1",
      B: "two\nlines",
      C: "q",
      D: "x",
    });
  });

  it("gives the backend its own env, not the gateway's secrets", () => {
    const cfg = resolveBrainosApiConfig({
      backendDir: "/x",
      port: 4100,
      env: { NODE_ENV: "production" },
    })!;
    const env = buildChildEnv(
      cfg,
      { PATH: "/bin", HOME: "/h", ALIBABA_API_KEY: "k", OPENCLAW_STATE_DIR: "/s" },
      42,
    );
    expect(env).toMatchObject({
      PATH: "/bin",
      HOME: "/h",
      OPENCLAW_STATE_DIR: "/s",
      NODE_ENV: "production",
      PORT: "4100",
      BRAINOS_API_PARENT_PID: "42",
    });
    expect(env.ALIBABA_API_KEY).toBeUndefined();
  });
});

describe("brainos-api supervisor", () => {
  it("starts the backend, restarts it after a crash, restarts on request and stops it", async () => {
    const dir = backendDir();
    const port = await freePort();
    process.env.GATEWAY_SECRET = "nope";
    cleanups.push(() => {
      delete process.env.GATEWAY_SECRET;
    });
    const sup = supervise(dir, port);
    sup.start();
    const first = await expect
      .poll(() => status(port), { timeout: 15000 })
      .toBeTruthy()
      .then(() => status(port));
    expect(first).toMatchObject({ port: String(port), extra: "x", fromFile: "yes", secret: null });
    expect(sup.status()).toMatchObject({ state: "running", pid: first!.pid });

    process.kill(first!.pid, "SIGKILL");
    await expect
      .poll(async () => (await status(port))?.pid ?? first!.pid, { timeout: 15000 })
      .not.toBe(first!.pid);
    const second = (await status(port))!;
    expect(sup.status().restarts).toBe(1);
    expect(sup.status().lastExit?.signal).toBe("SIGKILL");

    const after = await sup.restart();
    await expect
      .poll(async () => (await status(port))?.pid ?? second.pid, { timeout: 15000 })
      .not.toBe(second.pid);
    expect(after.state).not.toBe("stopped");

    await sup.stop();
    expect(sup.status().state).toBe("stopped");
    expect(await isPortBusy("127.0.0.1", port)).toBe(false);

    // Maintenance: started again after a stop.
    sup.start();
    await expect
      .poll(async () => (await status(port))?.port ?? null, { timeout: 15000 })
      .toBe(String(port));
    expect(sup.status().state).toBe("running");
  }, 60000);

  it("waits while another backend holds the port, then takes over", async () => {
    const dir = backendDir();
    const port = await freePort();
    const other = http.createServer((_q, s) => s.end('{"pid":0}'));
    await new Promise<void>((r) => {
      other.listen(port, "127.0.0.1", () => r());
    });
    const sup = supervise(dir, port);
    sup.start();
    await expect.poll(() => sup.status().state).toBe("waiting-port");
    expect((await status(port))?.pid).toBe(0);
    await new Promise<void>((r) => {
      other.close(() => r());
    });
    await expect.poll(async () => (await status(port))?.pid ?? 0, { timeout: 15000 }).not.toBe(0);
    expect(sup.status().state).toBe("running");
  }, 60000);

  it("does not start without the backend entry file", async () => {
    const port = await freePort();
    const sup = supervise(path.join(os.tmpdir(), "brainos-api-missing"), port);
    sup.start();
    await expect.poll(() => sup.status().state).toBe("waiting-port");
    expect(sup.status().pid).toBeNull();
  });
});
