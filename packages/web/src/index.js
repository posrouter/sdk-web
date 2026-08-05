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
// Events: 'state' | 'result' | 'raw' | 'natserror' | 'open' | 'error'.

const VERBS = ["pay", "void", "refund"];

export class POSRouterClient {
  /**
   * @param {object} [opts]
   * @param {string} [opts.baseUrl="/api"]  Origin-relative base where the bridge router is mounted.
   * @param {boolean} [opts.autoStream=true] Open the SSE result stream immediately.
   * @param {typeof fetch} [opts.fetch]      Override fetch (tests / SSR).
   */
  constructor(opts = {}) {
    this.baseUrl = (opts.baseUrl || "/api").replace(/\/$/, "");
    this._fetch = opts.fetch || globalThis.fetch?.bind(globalThis);
    this._listeners = new Map(); // event -> Set<fn>
    this._es = null;
    this.state = "idle";
    this.lane = null; // { terminalId, merchantId, subMerchantId } after connect()
    if (opts.autoStream !== false) this.openStream();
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
    // withCredentials so the bridge's session cookie (pr_sid) rides along.
    this._es = new EventSource(`${this.baseUrl}/events`, { withCredentials: true });
    this._es.addEventListener("open", () => this._emit("open"));
    this._es.addEventListener("state", (ev) => {
      const s = safeParse(ev.data)?.state;
      if (s) {
        this.state = s;
        this._emit("state", s);
      }
    });
    this._es.addEventListener("result", (ev) => this._emit("result", safeParse(ev.data)));
    this._es.addEventListener("raw", (ev) => this._emit("raw", safeParse(ev.data)));
    this._es.addEventListener("natserror", (ev) => this._emit("natserror", safeParse(ev.data)));
    this._es.addEventListener("error", (ev) => this._emit("error", ev));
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
  /** Connect a lane (terminal + merchant). Results only arrive on the connected lane. */
  async connect({ terminalId, merchantId, subMerchantId } = {}) {
    const info = await this._post("/connect", { terminalId, merchantId, subMerchantId });
    this.lane = { terminalId, merchantId, subMerchantId: subMerchantId || null };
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

  /** Tear down the client entirely (closes the SSE stream). */
  destroy() {
    this.closeStream();
    this._listeners.clear();
  }

  _verb(verb, req = {}) {
    if (!VERBS.includes(verb)) throw new Error(`unknown verb ${verb}`);
    if (!this.lane) throw new POSRouterClientError("NOT_CONNECTED", "call connect() before " + verb + "()");
    // Bridge validates lane match; we send terminal/merchant so it can enforce it.
    return this._post(`/${verb}`, { ...this.lane, ...req });
  }

  // ── transport ──────────────────────────────────────────────────────────
  async _get(path) {
    const res = await this._fetch(`${this.baseUrl}${path}`, { credentials: "include" });
    return this._json(res);
  }

  async _post(path, body) {
    const res = await this._fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    return this._json(res);
  }

  async _json(res) {
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok) {
      throw new POSRouterClientError(data?.code || `HTTP_${res.status}`, data?.error || `HTTP ${res.status}`);
    }
    return data;
  }
}

export class POSRouterClientError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "POSRouterClientError";
    this.code = code;
  }
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return { raw: s };
  }
}

export default POSRouterClient;
