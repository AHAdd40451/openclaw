/**
 * Config of the brainos-api plugin (plugins.entries.brainos-api.config). Without backendDir the plugin
 * does nothing, so enabling it by mistake never starts anything.
 */
import fs from "node:fs";
import path from "node:path";

export type BrainosApiConfig = {
  backendDir: string;
  entry: string;
  host: string;
  port: number;
  nodePath: string;
  envFile?: string;
  env: Record<string, string>;
  httpPath: string;
  serveHttp: boolean;
  maxMemoryMb?: number;
  /** Leave the backend running while the gateway restarts; the next gateway takes it back. */
  keepAcrossRestarts: boolean;
  /** How long a released backend waits for a gateway to take it back before it stops. */
  orphanGraceMs: number;
};

export const DEFAULT_HTTP_PATH = "/brainos-api";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/** "/brainos-api/" -> "/brainos-api"; refuses "/" (it would take every gateway path). */
export function normalizeHttpPath(value: unknown): string {
  const raw = str(value) ?? DEFAULT_HTTP_PATH;
  const trimmed = `/${raw.replace(/^\/+/, "").replace(/\/+$/, "")}`;
  if (trimmed === "/" || !/^\/[A-Za-z0-9._~/-]+$/.test(trimmed)) {
    throw new Error(`brainos-api: httpPath "${raw}" is not a usable path prefix`);
  }
  return trimmed;
}

export function resolveBrainosApiConfig(raw: unknown): BrainosApiConfig | null {
  const cfg = isRecord(raw) ? raw : {};
  const backendDir = str(cfg.backendDir);
  if (!backendDir) {
    return null;
  }
  const env: Record<string, string> = {};
  if (isRecord(cfg.env)) {
    for (const [key, value] of Object.entries(cfg.env)) {
      if (typeof value === "string") {
        env[key] = value;
      }
    }
  }
  const port = typeof cfg.port === "number" && Number.isInteger(cfg.port) ? cfg.port : 4000;
  const maxMemoryMb =
    typeof cfg.maxMemoryMb === "number" && cfg.maxMemoryMb > 0 ? cfg.maxMemoryMb : undefined;
  return {
    backendDir: path.resolve(backendDir),
    entry: str(cfg.entry) ?? "src/index.js",
    host: "127.0.0.1",
    port,
    nodePath: str(cfg.nodePath) ?? "node",
    ...(str(cfg.envFile) ? { envFile: path.resolve(str(cfg.envFile)!) } : {}),
    env,
    httpPath: normalizeHttpPath(cfg.httpPath),
    serveHttp: cfg.serveHttp !== false,
    ...(maxMemoryMb ? { maxMemoryMb } : {}),
    keepAcrossRestarts: cfg.keepAcrossRestarts !== false,
    orphanGraceMs:
      typeof cfg.orphanGraceMs === "number" && cfg.orphanGraceMs >= 10_000
        ? cfg.orphanGraceMs
        : 300_000,
  };
}

/** KEY=VALUE lines (optional `export`, quotes, # comments), like the backend's dotenv. */
export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)?\s*$/.exec(line);
    if (!match) {
      continue;
    }
    let value = (match[2] ?? "").trim();
    const quote = value[0];
    if (
      (quote === '"' || quote === "'" || quote === "`") &&
      value.endsWith(quote) &&
      value.length > 1
    ) {
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
      }
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    out[match[1]!] = value;
  }
  return out;
}

export function readEnvFile(file: string | undefined): Record<string, string> {
  if (!file) {
    return {};
  }
  try {
    return parseEnvText(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

// Only what a Node process needs from the gateway's own environment: the gateway's secrets and model
// keys stay out of the backend (it has its own env file), the OpenClaw paths keep its CLI on this gateway.
const INHERITED_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TZ",
  "SHELL",
  "TMPDIR",
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_PROFILE",
];

export function buildChildEnv(
  cfg: BrainosApiConfig,
  parentEnv: NodeJS.ProcessEnv,
  parentPid: number,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of INHERITED_ENV) {
    const value = parentEnv[key];
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  return {
    ...env,
    ...readEnvFile(cfg.envFile),
    ...cfg.env,
    PORT: String(cfg.port),
    BRAINOS_HOSTED_BY_GATEWAY: "1",
    BRAINOS_API_PARENT_PID: String(parentPid),
  };
}
