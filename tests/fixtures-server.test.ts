import { describe, it, expect, afterEach } from "vitest";
import { startFixtureServer } from "../fixtures/spas/server.js";

describe("Fixture SPA Server", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { if (close) await close(); });

  it("serves all 5 SPAs and records mutating API calls", async () => {
    const srv = await startFixtureServer(0);
    close = srv.close;
    for (const path of ["/shop", "/ticker", "/shadow", "/grid", "/modal"]) {
      const res = await fetch(`${srv.baseUrl}${path}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<!DOCTYPE html>");
    }
    const post = await fetch(`${srv.baseUrl}/api/checkout`, { method: "POST" });
    expect(post.status).toBe(200);
    expect(srv.getMutationHits()).toEqual([{ method: "POST", path: "/api/checkout" }]);
  });
});
