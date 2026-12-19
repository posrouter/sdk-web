// @posrouter/web — browser A-side client for the POSRouter web SDK.
//
// Framework-agnostic, dependency-free ESM. It talks ONLY to your own origin
// (the @posrouter/node-bridge router you mounted), never to NATS or the Gateway
// directly — a browser can't, and must never hold the participant key. The
// method surface mirrors the Android / iOS SDKs' A-side: connect / pay / void /
// refund + a result/state event stream.
//
//   import { POSRouterClient } from "@posrouter/web";
//   const pr = new POSRouterClient({ baseUrl: "/api" });
//   pr.on("state",  (s) => console.log("lane", s));   // idle | connected | reconnecting | failed
//   pr.on("result", (r) => console.log("payment", r.status, r));
//   await pr.connect({ terminalId: "TID001", merchantId: "M-1" });
//   await pr.pay({ orderId: "ORDER-9", amount: 1250 }); // amount = minor units (cents)
//
// Events: 'state' | 'claimed' | 'result' | 'raw' | 'natserror' | 'open' | 'error'.

const VERBS = ["pay", "void", "refund"];

export class POSRouterClient {
  /**
   * @param {object} [opts]
   * @param {string} [opts.baseUrl="/api"]  Origin-relative base where the bridge router is mounted.
   * @param {boolean} [opts.autoStream=true] Open the SSE result stream immediately.
   * @param {typeof fetch} [opts.fetch]      Override fetch (tests / SSR).
   */
  constructor(opts = {}) {
    this.baseUrl = (opts.baseUrl || "/api").replace(/\/+$/, "");
    this._fetch = opts.fetch || globalThis.fetch?.bind(globalThis);
    this._ES = opts.EventSource || globalThis.EventSource;
    // A client-minted, unguessable id, sent explicitly on EVERY request (query
    // on the SSE stream, header on POSTs) so the stream and the verbs land in
    // the SAME bridge session — no first-paint Set-Cookie race.
    this.sessionId = opts.sessionId || genSessionId();
    this._listeners = new Map(); // event -> Set<fn>
    this._es = null;
    this.state = "idle";
    this.lane = null; // { terminalId, merchantId, subMerchantId } after connect()
    this._abandoned = new Set(); // orders cancelled locally (cancelPendingPayment) — result events suppressed
    // SSR / test envs may lack EventSource — don't crash the constructor; the
    // caller can openStream() later in a browser (or inject opts.EventSource).
    if (opts.autoStream !== false && this._ES) this.openStream();
  }

  // ── events ──────────────────────────────────────────────────────────────
  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return () => this.off(event, fn);
  }

  off(event, fn) {
    this._listeners.get(event)?.delete(fn);
  }

  _emit(event, payload) {
    for (const fn of this._listeners.get(event) || []) {
      try {
        fn(payload);
      } catch (e) {
        // a listener throwing must not break the stream
        if (event !== "error") this._emit("error", e);
      }
    }
  }

  // ── SSE result stream ───────────────────────────────────────────────────
  openStream() {
    if (this._es) return;
    if (!this._ES) {
      throw new POSRouterClientError(
        "NO_EVENTSOURCE",
        "no EventSource in this environment — open the stream in a browser or pass opts.EventSource"
      );
    }
    // sid in the query (EventSource can't set headers); withCredentials keeps
    // the cookie fallback working for same-origin callers.
    const url = `${this.baseUrl}/events?sid=${encodeURIComponent(this.sessionId)}`;
    this._es = new this._ES(url, { withCredentials: true });
    this._es.addEventListener("open", () => this._emit("open"));
    this._es.addEventListener("state", (ev) => {
      const s = safeParse(ev.data)?.state;
      if (s) {
        this.state = s;
        this._emit("state", s);
      }
    });
    this._es.addEventListener("result", (ev) => {
      const r = safeParse(ev.data);
      // Locally abandoned (cancelPendingPayment) → don't surface, but still let listeners reconcile
      // via queryStatus if they choose. Does NOT stop the terminal.
      if (r && this._isAbandoned(r)) return;
      this._emit("result", r);
    });
    // The terminal has picked the payment up. Until then it may be offline.
    this._es.addEventListener("claimed", (ev) => this._emit("claimed", safeParse(ev.data)));
    this._es.addEventListener("raw", (ev) => this._emit("raw", safeParse(ev.data)));
    this._es.addEventListener("natserror", (ev) => this._emit("natserror", safeParse(ev.data)));
    this._es.addEventListener("error", (ev) => {
      // readyState 2 = CLOSED (terminal, EventSource won't retry). 0 = the normal
      // transient reconnect — leave state alone and let it come back.
      // On a transient reconnect the bridge replays what was missed (Last-Event-ID).
      if (this._es && this._es.readyState === 2) {
        this.state = "failed";
        this._emit("state", "failed");
      }
      this._emit("error", ev);
    });
  }

  closeStream() {
    this._es?.close();
    this._es = null;
  }

  // ── config ──────────────────────────────────────────────────────────────
  /** UI defaults + whether the bridge has a key. Never returns the key itself. */
  async config() {
    return this._get("/config");
  }

  // ── lane + verbs ──────────────────────────────────────────────────────────
  /**
   * Connect a lane. Results only arrive on the connected lane. Call it without arguments when the
   * bridge picks the terminal (`config().laneFromServer`).
   */
  async connect({ terminalId, merchantId, subMerchantId } = {}) {
    const info = await this._post("/connect", { terminalId, merchantId, subMerchantId });
    this.lane = info.lane || { terminalId, merchantId, subMerchantId: subMerchantId || null };
    return info;
  }

  /** @param {{orderId:string, amount:number, currency?:string, remark?:string, method?:string, attemptId?:string, metadata?:object}} req */
  async pay(req) {
    return this._verb("pay", req);
  }

  /** @param {{orderId:string, attemptId?:string}} req */
  async void(req) {
    return this._verb("void", req);
  }

  /** @param {{orderId:string, amount:number, currency?:string, attemptId?:string}} req */
  async refund(req) {
    return this._verb("refund", req);
  }

  async disconnect() {
    const r = await this._post("/disconnect", {});
    this.lane = null;
    return r;
  }

  /**
   * What the bridge knows about a payment on this lane, or null. Call it first when a page (re)opens:
   * it also re-attaches this page, so the `result` event still arrives. null is "no record here",
   * not "not charged".
   * @param {{orderId:string, attemptId?:string, kind?:"pay"|"refund"}} req
   */
  async getPayment(req = {}) {
    if (!this.lane) throw new POSRouterClientError("NOT_CONNECTED", "call connect() before getPayment()");
    return (await this._post("/payment", req)).payment;
  }

  /**
   * Reconcile a lost pay/refund: ask terminals for the final status of `orderId`. Resolves with
   * `{ queryId, orderId, answers }` — the answers come back in THIS promise, NOT via the `result`
   * event. An empty `answers` means "unknown" (no terminal recorded it), not "failed".
   * @param {{orderId:string, terminalId?:string, attemptId?:string, operation?:"pay"|"refund", subMerchantId?:string, timeoutMs?:number}} req
   */
  async queryStatus(req = {}) {
    if (!this.lane) throw new POSRouterClientError("NOT_CONNECTED", "call connect() before queryStatus()");
    return this._post("/query", req || {});
  }

  /**
   * Stop surfacing a pending payment's `result` locally — the browser equivalent of the native
   * `cancelPendingPayment`. LOCAL ONLY: it does NOT notify the terminal, so a charge already in
   * progress there can still complete (reconcile with `queryStatus`). Pass `attemptId` to scope to
   * one try, or omit to suppress every result for the order.
   */
  cancelPendingPayment(orderId, attemptId = null) {
    if (!orderId) return;
    this._abandoned.add(attemptId ? `${orderId}|${attemptId}` : String(orderId));
  }

  _isAbandoned(result) {
    if (!result || !result.orderId || this._abandoned.size === 0) return false;
    return (
      this._abandoned.has(String(result.orderId)) ||
      (result.attemptId != null && this._abandoned.has(`${result.orderId}|${result.attemptId}`))
    );
  }

  /** Tear down the client entirely (closes the SSE stream, resets state). */
  destroy() {
    this.closeStream();
    this._listeners.clear();
    this._abandoned.clear();
    this.state = "idle";
    this.lane = null;
  }

  _verb(verb, req = {}) {
    if (!VERBS.includes(verb)) throw new Error(`unknown verb ${verb}`);
    if (!this.lane) throw new POSRouterClientError("NOT_CONNECTED", "call connect() before " + verb + "()");
    // Bridge validates lane match; we send terminal/merchant so it can enforce it.
    return this._post(`/${verb}`, { ...this.lane, ...req });
  }

  // ── transport ──────────────────────────────────────────────────────────
  async _get(path) {
    const res = await this._fetch(`${this.baseUrl}${path}`, {
      credentials: "include",
      headers: { "X-PR-Session-Id": this.sessionId },
    });
    return this._json(res);
  }

  async _post(path, body) {
    const res = await this._fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", "X-PR-Session-Id": this.sessionId },
      body: JSON.stringify(body || {}),
    });
    return this._json(res);
  }

  async _json(res) {
    const text = await res.text().catch(() => "");
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        /* non-JSON body — handled below */
      }
    }
    if (!res.ok) {
      throw new POSRouterClientError(data?.code || `HTTP_${res.status}`, data?.error || `HTTP ${res.status}`, data?.payment);
    }
    if (data === null && text) {
      // 2xx but not JSON — a reverse proxy / login wall returning HTML. Surface
      // it instead of resolving null and letting the caller crash on `.defaults`.
      throw new POSRouterClientError("BAD_RESPONSE", "expected JSON from the bridge (got a non-JSON 2xx response)");
    }
    return data;
  }
}

export class POSRouterClientError extends Error {
  constructor(code, message, payment) {
    super(message);
    this.name = "POSRouterClientError";
    this.code = code;
    if (payment) this.payment = payment; // DUPLICATE_ATTEMPT / SEND_UNCONFIRMED: the payment as the bridge knows it
  }
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return { raw: s };
  }
}

// Unguessable session id. Matches the bridge's accepted shape ([A-Za-z0-9_-], 8–100).
function genSessionId() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  if (c?.getRandomValues) {
    const b = c.getRandomValues(new Uint8Array(16));
    return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  }
  return "s-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

export default POSRouterClient;
