import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { CDPClient } from "./client.js";

export interface BrowserHandle {
  client: CDPClient;
  primarySessionId: string;
  targetId: string;
  browserWsUrl: string;
  attached: boolean;
  close(): Promise<void>;
}

export interface LaunchOptions {
  attachPort?: number;
  headless?: boolean;
}

export function resolveBrowserExecutable(): string {
  const envPath = process.env.SPECDOM_BROWSER_PATH ?? process.env.CHROME_PATH;
  if (envPath && existsSync(envPath)) return envPath;

  const candidates: string[] = [];
  try {
    candidates.push(chromium.executablePath());
  } catch {
    // Playwright browser cache may not be installed; fall back to system binaries.
  }
  if (process.platform === "win32") {
    candidates.push(
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push(
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/snap/bin/chromium",
    );
  }
  for (const candidate of candidates) {
    if (candidate !== "" && existsSync(candidate)) return candidate;
  }
  throw new Error("No local Chromium/Edge executable found. Set SPECDOM_BROWSER_PATH to override.");
}

async function attachPrimary(client: CDPClient): Promise<{ sessionId: string; targetId: string }> {
  const { targetInfos } = await client.send<{
    targetInfos: Array<{ targetId: string; type: string }>;
  }>("Target.getTargets");
  let target = targetInfos.find((t) => t.type === "page");
  if (!target) {
    const created = await client.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
    });
    target = { targetId: created.targetId, type: "page" };
  }
  const { sessionId } = await client.send<{ sessionId: string }>("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  await client.send("Page.enable", {}, sessionId);
  await client.send("Runtime.enable", {}, sessionId);
  await client.send("Network.enable", {}, sessionId);
  return { sessionId, targetId: target.targetId };
}

async function attachToPort(port: number): Promise<BrowserHandle> {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`);
  if (!res.ok) throw new Error(`No CDP endpoint on port ${port}: HTTP ${res.status}`);
  const info = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!info.webSocketDebuggerUrl) {
    throw new Error(`CDP endpoint on port ${port} did not expose webSocketDebuggerUrl`);
  }
  const client = await CDPClient.connect(info.webSocketDebuggerUrl);
  const { sessionId, targetId } = await attachPrimary(client);
  let closed = false;
  return {
    client,
    primarySessionId: sessionId,
    targetId,
    browserWsUrl: info.webSocketDebuggerUrl,
    attached: true,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await client.send("Target.detachFromTarget", { sessionId });
      } catch {
        // The attached browser may already have torn down the session.
      }
      await client.close();
    },
  };
}

function launchBrowserProcess(
  headless: boolean,
  profileDir: string,
): Promise<{ proc: ChildProcess; wsUrl: string }> {
  return new Promise((resolve, reject) => {
    const exe = resolveBrowserExecutable();
    const args = [
      ...(headless ? ["--headless=new"] : []),
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-extensions",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-sandbox",
      "--window-size=1280,900",
      "about:blank",
    ];
    const proc = spawn(exe, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill("SIGKILL");
      reject(new Error(`Browser launch timed out. stderr: ${stderr.slice(-500)}`));
    }, 30_000);

    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ proc, wsUrl: match[1]! });
      }
    });
    proc.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to spawn browser: ${err.message}`));
    });
    proc.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Browser exited early with code ${code}. stderr: ${stderr.slice(-500)}`));
    });
  });
}

async function launchLocal(headless: boolean): Promise<BrowserHandle> {
  const profileDir = await mkdtemp(join(tmpdir(), "specdom-browser-"));
  let proc: ChildProcess | undefined;
  try {
    const launched = await launchBrowserProcess(headless, profileDir);
    proc = launched.proc;
    const client = await CDPClient.connect(launched.wsUrl);
    const { sessionId, targetId } = await attachPrimary(client);
    let closed = false;
    return {
      client,
      primarySessionId: sessionId,
      targetId,
      browserWsUrl: launched.wsUrl,
      attached: false,
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          await client.send("Browser.close");
        } catch {
          // Browser.close often closes the socket before replying.
        }
        await client.close();
        if (proc && proc.exitCode === null) {
          const exited = new Promise<void>((resolve) => {
            proc!.once("exit", () => resolve());
            setTimeout(() => resolve(), 1000).unref();
          });
          proc.kill("SIGKILL");
          await exited;
        }
        await rm(profileDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        }).catch(() => {});
      },
    };
  } catch (err) {
    if (proc && proc.exitCode === null) proc.kill("SIGKILL");
    await rm(profileDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    }).catch(() => {});
    throw err;
  }
}

export async function launchOrAttachBrowser(opts: LaunchOptions = {}): Promise<BrowserHandle> {
  if (opts.attachPort !== undefined) return attachToPort(opts.attachPort);
  return launchLocal(opts.headless !== false);
}
