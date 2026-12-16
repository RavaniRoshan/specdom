import WebSocket from "ws";

export type CDPEventHandler = (params: any, sessionId?: string) => void;

interface PendingCall {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

export class CDPClient {
  private readonly ws: WebSocket;
  private readonly timeoutMs: number;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly handlers = new Map<string, Set<CDPEventHandler>>();
  private isClosed = false;
  private closePromise: Promise<void> | null = null;

  private constructor(ws: WebSocket, timeoutMs: number) {
    this.ws = ws;
    this.timeoutMs = timeoutMs;
    ws.on("message", (data) => this.handleMessage(data.toString()));
    ws.on("close", () => this.handleClose());
    ws.on("error", () => this.handleClose());
  }

  static connect(wsUrl: string, opts: { timeoutMs?: number } = {}): Promise<CDPClient> {
    const timeoutMs = opts.timeoutMs ?? 10_000;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { maxPayload: 256 * 1024 * 1024 });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`CDP connect timed out after ${timeoutMs}ms: ${wsUrl}`));
      }, timeoutMs);
      const onError = (err: Error) => {
        clearTimeout(timer);
        reject(new Error(`CDP connect failed: ${err.message}`));
      };
      ws.once("error", onError);
      ws.once("open", () => {
        clearTimeout(timer);
        ws.off("error", onError);
        resolve(new CDPClient(ws, timeoutMs));
      });
    });
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (this.isClosed) {
      return Promise.reject(new Error(`CDP client is closed; cannot send ${method}`));
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId !== undefined) payload.sessionId = sessionId;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  on(event: string, handler: CDPEventHandler): void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler);
  }

  off(event: string, handler: CDPEventHandler): void {
    const set = this.handlers.get(event);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) this.handlers.delete(event);
  }

  listenerCount(event?: string): number {
    if (event !== undefined) return this.handlers.get(event)?.size ?? 0;
    let total = 0;
    for (const set of this.handlers.values()) total += set.size;
    return total;
  }

  get closed(): boolean {
    return this.isClosed;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = new Promise<void>((resolve) => {
      if (this.isClosed) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      this.ws.once("close", finish);
      try {
        this.ws.close();
      } catch {
        this.ws.terminate();
      }
      setTimeout(() => {
        if (!this.isClosed) this.ws.terminate();
        finish();
      }, 1000).unref();
    });
    return this.closePromise;
  }

  private handleMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(
          new Error(`CDP ${pending.method} failed: ${msg.error.message ?? JSON.stringify(msg.error)}`),
        );
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }
    if (typeof msg.method === "string") {
      const set = this.handlers.get(msg.method);
      if (!set) return;
      for (const handler of Array.from(set)) {
        handler(msg.params ?? {}, msg.sessionId as string | undefined);
      }
    }
  }

  private handleClose(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`CDP connection closed during ${pending.method}`));
      this.pending.delete(id);
    }
  }
}
