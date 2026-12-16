import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

export interface FixtureServer {
  baseUrl: string;
  getMutationHits(): Array<{ method: string; path: string }>;
  resetMutationHits(): void;
  close(): Promise<void>;
}

const PAGES_DIR = join(dirname(fileURLToPath(import.meta.url)), "pages");
const templateCache = new Map<string, string>();

function readPage(file: string): string {
  let tpl = templateCache.get(file);
  if (tpl === undefined) {
    tpl = readFileSync(join(PAGES_DIR, file), "utf8");
    templateCache.set(file, tpl);
  }
  return tpl;
}

const ROUTES: Record<string, string> = {
  "/shop": "shop.html",
  "/ticker": "ticker.html",
  "/shadow": "shadow.html",
  "/shadow-frame": "shadow-frame.html",
  "/shadow-cross": "shadow-cross.html",
  "/grid": "grid.html",
  "/modal": "modal.html",
};

export async function startFixtureServer(port = 0): Promise<FixtureServer> {
  const hits: Array<{ method: string; path: string }> = [];
  let actualPort = port;

  const server = createServer((req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;

    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      hits.push({ method, path });
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: true, method, path }));
      return;
    }

    const pageFile = ROUTES[path];
    if (pageFile !== undefined) {
      const html = readPage(pageFile).replaceAll("{{PORT}}", String(actualPort));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(method === "HEAD" ? undefined : html);
      return;
    }
    if (path.startsWith("/api/")) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: true, path }));
      return;
    }
    if (path === "/") {
      res.writeHead(302, { location: "/shop" });
      res.end();
      return;
    }
    if (path === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () => resolve());
  });
  actualPort = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${actualPort}`,
    getMutationHits: () => hits.map((h) => ({ ...h })),
    resetMutationHits: () => {
      hits.length = 0;
    },
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}
