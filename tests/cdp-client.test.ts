import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startFixtureServer, type FixtureServer } from "../fixtures/spas/server.js";
import { launchOrAttachBrowser, resolveBrowserExecutable } from "../src/cdp/launcher.js";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // keep polling until the deadline
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

describe("Raw CDP client & launcher", () => {
  let srv: FixtureServer;
  beforeAll(async () => {
    srv = await startFixtureServer(0);
  });
  afterAll(async () => {
    await srv.close();
  });

  it("launches local headless Chromium, runs Page.navigate, and evaluates via Runtime.evaluate", async () => {
    const browser = await launchOrAttachBrowser({ headless: true });
    try {
      await browser.client.send("Page.enable", {}, browser.primarySessionId);
      await browser.client.send("Runtime.enable", {}, browser.primarySessionId);

      let loadFired = false;
      const onLoad = (_params: unknown, sessionId?: string) => {
        if (sessionId === browser.primarySessionId) loadFired = true;
      };
      browser.client.on("Page.loadEventFired", onLoad);

      const nav = await browser.client.send<{ frameId: string }>(
        "Page.navigate",
        { url: `${srv.baseUrl}/shop` },
        browser.primarySessionId,
      );
      expect(nav.frameId).toBeTruthy();
      await waitFor(async () => loadFired);

      const evaluated = await browser.client.send<{ result: { value: string } }>(
        "Runtime.evaluate",
        { expression: "document.title", returnByValue: true },
        browser.primarySessionId,
      );
      expect(evaluated.result.value).toBe("Shop SPA");

      browser.client.off("Page.loadEventFired", onLoad);
      expect(browser.client.listenerCount("Page.loadEventFired")).toBe(0);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("attaches to an existing debugging port (Edge WebView2 attachment simulation)", async () => {
    const port = await getFreePort();
    const profile = await mkdtemp(join(tmpdir(), "specdom-attach-"));
    const child = spawn(
      resolveBrowserExecutable(),
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profile}`,
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    try {
      await waitFor(async () => {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`);
        return res.ok;
      });

      const attached = await launchOrAttachBrowser({ attachPort: port });
      try {
        await attached.client.send("Page.enable", {}, attached.primarySessionId);
        await attached.client.send(
          "Page.navigate",
          { url: `${srv.baseUrl}/shop` },
          attached.primarySessionId,
        );
        await waitFor(async () => {
          const r = await attached.client.send<{ result: { value: string } }>(
            "Runtime.evaluate",
            { expression: "document.title", returnByValue: true },
            attached.primarySessionId,
          );
          return r.result.value === "Shop SPA";
        });
      } finally {
        await attached.close();
      }
    } finally {
      child.kill("SIGKILL");
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          child.once("exit", () => resolve());
        });
      }
      await rm(profile, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
  }, 60_000);
});
