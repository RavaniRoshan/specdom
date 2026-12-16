import type { CDPClient, CDPEventHandler } from "../cdp/client.js";

interface FirewallEntry {
  client: CDPClient;
  handler: CDPEventHandler;
}

export class MutationFirewall {
  private readonly entries = new Map<string, FirewallEntry>();
  private readonly denylist = new Set<string>();
  private blockedRequestCount = 0;

  async attach(
    client: CDPClient,
    sessionId: string,
    onBlocked: (method: string, url: string) => void,
  ): Promise<void> {
    if (this.entries.has(sessionId)) {
      await this.detach(client, sessionId);
    }

    const handler: CDPEventHandler = (params, eventSessionId) => {
      if (eventSessionId !== sessionId) return;
      const requestId = params?.requestId;
      if (typeof requestId !== "string") return;
      const request = params?.request ?? {};
      const method = String(request.method ?? "GET").toUpperCase();
      const url = String(request.url ?? "");

      if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
        void client.send("Fetch.continueRequest", { requestId }, sessionId).catch(() => {
          // Target may have been closed while the request was paused.
        });
        return;
      }

      this.blockedRequestCount++;
      void (async () => {
        try {
          await client.send(
            "Fetch.failRequest",
            { requestId, errorReason: "BlockedByClient" },
            sessionId,
          );
        } catch {
          // Target may have been closed while the request was paused.
        }
        try {
          onBlocked(method, url);
        } catch {
          // Observer callback failures must not break CDP event dispatch.
        }
      })();
    };

    client.on("Fetch.requestPaused", handler);
    try {
      await client.send(
        "Fetch.enable",
        { patterns: [{ urlPattern: "*", requestStage: "Request" }] },
        sessionId,
      );
    } catch (err) {
      client.off("Fetch.requestPaused", handler);
      throw err;
    }
    this.entries.set(sessionId, { client, handler });
  }

  async detach(client: CDPClient, sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.entries.delete(sessionId);
    entry.client.off("Fetch.requestPaused", entry.handler);
    try {
      await client.send("Fetch.disable", {}, sessionId);
    } catch {
      // The shadow target may already be closed.
    }
  }

  listenerCount(): number {
    return this.entries.size;
  }

  get blockedRequests(): number {
    return this.blockedRequestCount;
  }

  markNonSpeculatable(routePattern: string, sid: string): void {
    this.denylist.add(`${routePattern}|${sid}`);
  }

  isDenylisted(routePattern: string, sid: string): boolean {
    return this.denylist.has(`${routePattern}|${sid}`);
  }

  get denylistSize(): number {
    return this.denylist.size;
  }
}
