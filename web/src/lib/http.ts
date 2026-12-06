import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type HttpResult = {
  status: number;
  body: string;
  cookies: string;
};

function curlBin(): string {
  return process.platform === "win32" ? "curl.exe" : "curl";
}

/**
 * Node fetch is undici. NSE/Akamai often resets that TLS handshake, so curl
 * remains the last resort after a short undici attempt, when the runtime has a
 * curl binary. Cookies live in memory per host; each curl call gets them on the
 * command line and writes any new ones to a jar file of its own.
 * Concurrency is capped per host, the queue behind it is capped too, and a whole
 * call (queue wait and retries) has one deadline that fits a serverless request.
 */
const HOST_LIMIT = 3;
const MAX_WAITING = 24;
const CALL_DEADLINE_MS = 12_000;
const FETCH_TIMEOUT_MS = 5_000;
const CURL_TIMEOUT_MS = 6_000;
const slots = new Map<string, number>();
const waiters = new Map<string, Array<() => void>>();
const memoryCookies = new Map<string, string>();
const breaker = new Map<string, { failures: number; openUntil: number }>();

async function withHostSlot<T>(host: string, run: () => Promise<T>): Promise<T> {
  while ((slots.get(host) ?? 0) >= HOST_LIMIT) {
    const queue = waiters.get(host) ?? [];
    if (queue.length >= MAX_WAITING) throw new Error(`upstream busy: ${host}`);
    await new Promise<void>((resolve) => {
      queue.push(resolve);
      waiters.set(host, queue);
    });
  }
  slots.set(host, (slots.get(host) ?? 0) + 1);
  try {
    return await run();
  } finally {
    slots.set(host, Math.max(0, (slots.get(host) ?? 1) - 1));
    const next = waiters.get(host)?.shift();
    next?.();
  }
}

function noteFailure(host: string) {
  const row = breaker.get(host) ?? { failures: 0, openUntil: 0 };
  row.failures += 1;
  if (row.failures >= 4) row.openUntil = Date.now() + 20_000;
  breaker.set(host, row);
}

function noteSuccess(host: string) {
  breaker.set(host, { failures: 0, openUntil: 0 });
}

export function hostBreaker(host: string): { open: boolean; failures: number } {
  const row = breaker.get(host);
  return { open: Boolean(row && row.openUntil > Date.now()), failures: row?.failures ?? 0 };
}

let curlCheck: Promise<boolean> | null = null;

/** Whether this runtime has a working curl binary. Checked once per instance. */
export function curlAvailable(): Promise<boolean> {
  curlCheck ??= new Promise<boolean>((resolve) => {
    try {
      const child = spawn(curlBin(), ["--version"], { windowsHide: true, stdio: "ignore" });
      child.on("error", () => resolve(false));
      child.on("exit", (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
  return curlCheck;
}

function execCurl(args: string[]): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(curlBin(), args, { windowsHide: true });
    const out: Buffer[] = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.resume();
    child.on("error", reject);
    child.on("exit", (code) => {
      resolve({
        stdout: Buffer.concat(out).toString("utf8"),
        code: code ?? 1,
      });
    });
  });
}

/** Pair name=value from each Set-Cookie. Do not split the header on commas: Expires dates contain them. */
export function joinSetCookies(headers: { getSetCookie?: () => string[] }): string {
  return (headers.getSetCookie?.() ?? [])
    .map((line) => line.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ");
}

async function fetchOnce(url: string, headers: Record<string, string>, host: string, timeoutMs: number): Promise<HttpResult> {
  const cookie = memoryCookies.get(host);
  const response = await fetch(url, {
    headers: {
      ...headers,
      ...(cookie ? { cookie } : {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "follow",
  });
  const setCookie = joinSetCookies(response.headers);
  if (setCookie) memoryCookies.set(host, setCookie);
  return { status: response.status, body: await response.text(), cookies: memoryCookies.get(host) ?? "" };
}

/**
 * Undici first. Curl is only the fallback when NSE resets the Node TLS socket.
 */
export async function httpsGet(
  url: string,
  headers: Record<string, string>,
): Promise<HttpResult> {
  const host = new URL(url).host;
  const gate = breaker.get(host);
  if (gate && gate.openUntil > Date.now()) {
    throw new Error(`breaker open for ${host}`);
  }
  const deadline = Date.now() + CALL_DEADLINE_MS;
  const left = () => deadline - Date.now();
  const canCurl = await curlAvailable();
  return withHostSlot(host, async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3 && left() > 500; attempt += 1) {
      try {
        const viaFetch = await fetchOnce(url, headers, host, Math.min(FETCH_TIMEOUT_MS, left()));
        if (viaFetch.status === 403 || viaFetch.status === 429 || viaFetch.status >= 500) {
          throw new Error(`HTTP ${viaFetch.status}`);
        }
        if (/Access Denied/i.test(viaFetch.body)) throw new Error("HTTP 403: Access Denied");
        noteSuccess(host);
        return viaFetch;
      } catch (err) {
        lastError = err;
        if (canCurl && left() > 1_000) {
          try {
            const viaCurl = await curlGet(url, headers, host, Math.min(CURL_TIMEOUT_MS, left()));
            if (viaCurl.status === 429 || viaCurl.status >= 500) throw new Error(`HTTP ${viaCurl.status}`);
            noteSuccess(host);
            return viaCurl;
          } catch (curlErr) {
            lastError = curlErr;
          }
        }
        noteFailure(host);
        const wait = Math.min(4_000, 250 * 2 ** attempt) + Math.floor(Math.random() * 150);
        if (left() <= wait + 500) break;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`upstream timeout: ${host}`);
  });
}

async function curlGet(url: string, headers: Record<string, string>, host: string, timeoutMs: number): Promise<HttpResult> {
  const jar = path.join(os.tmpdir(), `ocls-jar-${process.pid}-${randomUUID()}.txt`);
  const cookie = memoryCookies.get(host);
  const args = [
    "-sL",
    "--compressed",
    "--max-time",
    String(Math.max(1, Math.floor(timeoutMs / 1000))),
    "-c",
    jar,
    ...(cookie ? ["-b", cookie] : []),
    "-w",
    "\n__HTTP_STATUS__:%{http_code}",
    "-A",
    headers["User-Agent"] ||
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  ];

  const skip = new Set(["user-agent", "cookie", "connection", "accept-encoding", "host"]);
  for (const [k, v] of Object.entries(headers)) {
    if (skip.has(k.toLowerCase())) continue;
    args.push("-H", `${k}: ${v}`);
  }
  args.push(url);

  try {
    const { stdout, code } = await execCurl(args);
    if (code !== 0) {
      throw new Error(`curl failed (${code}) for ${host}`);
    }

    const marker = "\n__HTTP_STATUS__:";
    const idx = stdout.lastIndexOf(marker);
    const status = idx >= 0 ? Number(stdout.slice(idx + marker.length).trim()) : 0;
    const body = idx >= 0 ? stdout.slice(0, idx) : stdout;

    // Keep what the server set on this call, on top of what the host already had.
    const merged = new Map<string, string>();
    for (const pair of (cookie ?? "").split(";")) {
      const [name, ...rest] = pair.trim().split("=");
      if (name) merged.set(name, rest.join("="));
    }
    try {
      for (const line of fs.readFileSync(jar, "utf8").split("\n")) {
        if (!line || (line.startsWith("#") && !line.startsWith("#HttpOnly_"))) continue;
        const parts = line.split("\t");
        if (parts.length >= 7) merged.set(parts[5]!, parts[6]!.trim());
      }
    } catch {
      /* no jar written: no new cookies */
    }
    const cookies = [...merged].map(([name, value]) => `${name}=${value}`).join("; ");
    if (cookies) memoryCookies.set(host, cookies);

    return {
      status: Number.isFinite(status) ? status : 0,
      body,
      cookies,
    };
  } finally {
    fs.rm(jar, { force: true }, () => undefined);
  }
}

export async function httpsGetJson<T>(
  url: string,
  headers: Record<string, string>,
): Promise<{ data: T; cookies: string; status: number }> {
  const res = await httpsGet(url, headers);
  if (res.status >= 400) {
    throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 180)}`);
  }
  if (/Access Denied/i.test(res.body)) {
    throw new Error("HTTP 403: Access Denied");
  }
  return {
    data: JSON.parse(res.body) as T,
    cookies: res.cookies,
    status: res.status,
  };
}
