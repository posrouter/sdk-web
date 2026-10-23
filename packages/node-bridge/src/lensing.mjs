// Lensing core — the A-side (initiator) half of the POSRouter Level-2 wire.
// Extracted verbatim from demo-website/server/lensing.mjs, itself ported from
// sdk-android/.../core/lensing. This is the byte-compatible reference the
// terminal (kiosk B-side), the Android SDK, and the iOS SDK all agree with —
// do NOT reshape the payloads or subjects without changing all four in lockstep.
//
// Runs on Node (the bridge), never in the browser, because:
//   • a browser cannot open a raw TCP NATS connection (nats://…:4222), and
//   • the participant key must never ship to the browser.
//
// Faithful to the SDK on the parts that must match the terminal:
//   • /init HMAC handshake            → fetchNatsCredentials + computeSignature
//   • 6-segment subjects              → subjects (V1.6)
//   • PaymentRequest / Void / Refund  → buildPay/Void/RefundPayload
//
// See ../../../../protocol-specs/level-2-lensing_en.md.

import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { connect as natsConnect, StringCodec, createInbox } from "nats";

const sc = StringCodec();

// ── Gateway /init: HMAC-SHA256(key, key + timestamp) → { nats_url, nats_token } ──
export function computeSignature(key, timestamp) {
  return crypto
    .createHmac("sha256", key)
    .update(key + timestamp)
    .digest("hex");
}

export async function fetchNatsCredentials({ code, key, gatewayBaseUrl }) {
  const initUrl = resolveInitUrl(gatewayBaseUrl);
  const timestamp = String(Date.now());
  const signature = computeSignature(key, timestamp);

  const res = await fetch(`${initUrl}?code=${encodeURIComponent(code)}`, {
    method: "GET",
    headers: { "X-PR-Timestamp": timestamp, "X-PR-Signature": signature },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => `HTTP ${res.status}`);
    throw new LensingError("GATEWAY_ERROR", `/init ${res.status}: ${body}`);
  }
  const json = await res.json();
  if (!json.nats_url || !json.nats_token) {
    throw new LensingError("GATEWAY_ERROR", "init response missing nats_url / nats_token");
  }
  return { natsUrl: json.nats_url, natsToken: json.nats_token };
}

function resolveInitUrl(base) {
  const raw = (base || "").trim() || "https://gateway.posrouter.com";
  if (/\/init$/i.test(raw)) return raw;
  if (/\/matrix$/i.test(raw)) return raw.replace(/\/matrix$/i, "/init");
  return raw.endsWith("/") ? `${raw}init` : `${raw}/init`;
}

// ── Subjects: lensing.{acquirer}.{merchant}.{sub|_}.{terminal}.{verb} ──
const SUB_PLACEHOLDER = "_";

// Status-query terminal sentinel: `_ALL` as the terminal segment targets every terminal of the
// merchant (e.g. lensing.SUPY.abc123._._ALL.query). Matches the Android / iOS SDKs.
const BROADCAST_TERMINAL_ID = "_ALL";

function subSegment(subMerchantId) {
  const t = (subMerchantId ?? "").trim();
  if (t === SUB_PLACEHOLDER) throw new Error(`subMerchantId must not be '${SUB_PLACEHOLDER}'`);
  return t === "" ? SUB_PLACEHOLDER : t;
}

function seg(value, label) {
  const v = String(value ?? "");
  if (v.trim() === "") throw new Error(`${label} must not be blank`);
  if (v.includes(".")) throw new Error(`${label} must not contain '.'`);
  return v;
}

function namespacePrefix(scope) {
  return [
    "lensing",
    seg(String(scope.acquirerCode).toUpperCase(), "acquirerCode"),
    seg(scope.merchantId, "merchantId"),
    subSegment(scope.subMerchantId),
    seg(scope.terminalId, "terminalId"),
  ].join(".");
}

export const subjects = {
  pay: (s) => `${namespacePrefix(s)}.pay`,
  result: (s) => `${namespacePrefix(s)}.result`,
  voidVerb: (s) => `${namespacePrefix(s)}.void`,
  refund: (s) => `${namespacePrefix(s)}.refund`,
  claimed: (s) => `${namespacePrefix(s)}.claimed`,
  query: (s) => `${namespacePrefix(s)}.query`,
};

// ── Wire payload builders (match the Kotlin toJsonString field-for-field) ──
export function defaultAttemptId(orderId) {
  return `${orderId}#1`;
}

export function buildPayPayload(cfg, req) {
  const attemptId = req.attemptId || defaultAttemptId(req.orderId);
  const payload = {
    terminalId: req.terminalId,
    amount: req.amount, // integer minor units (cents)
    currency: req.currency || cfg.currency,
    targetPackageName: cfg.targetPackageName,
    targetScheme: cfg.targetScheme,
    orderId: req.orderId,
    attemptId,
    attemptCode: cfg.acquirerCode, // pins attemptCode = acquirerCode
    acquirerCode: cfg.acquirerCode,
    merchantId: req.merchantId,
  };
  if (req.remark) payload.remark = req.remark;
  if (req.method) payload.method = req.method;
  if (req.subMerchantId) payload.subMerchantId = req.subMerchantId;
  payload.metadata = req.metadata && Object.keys(req.metadata).length ? req.metadata : {};
  return { payload, attemptId };
}

export function buildVoidPayload(cfg, req) {
  const attemptId = req.attemptId || defaultAttemptId(req.orderId);
  const payload = {
    acquirerCode: cfg.acquirerCode,
    merchantId: req.merchantId,
    terminalId: req.terminalId,
    orderId: req.orderId,
    attemptId,
    reason: "initiator_void",
    voidedAt: Date.now(),
  };
  if (req.subMerchantId) payload.subMerchantId = req.subMerchantId;
  return { payload, attemptId };
}

export function buildRefundPayload(cfg, req) {
  const attemptId = req.attemptId || `${req.orderId}#refund`;
  const payload = {
    terminalId: req.terminalId,
    orderId: req.orderId,
    amount: req.amount,
    currency: req.currency || cfg.currency,
    targetPackageName: cfg.targetPackageName,
    targetScheme: cfg.targetScheme,
    attemptId,
    attemptCode: cfg.acquirerCode,
    acquirerCode: cfg.acquirerCode,
    merchantId: req.merchantId,
  };
  if (req.subMerchantId) payload.subMerchantId = req.subMerchantId;
  return { payload, attemptId };
}

export class LensingError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ── Hub: ONE shared NATS connection (participant identity), many isolated sessions ──
// Multi-user model. Every browser gets its own Session — its own lane, its own
// result subscription, its own SSE listeners — so one user's Connect/Pay never
// disturbs another's. They all ride a single warm participant NATS connection
// (shared identity), and result messages are routed per-subject to the sessions
// that asked for that lane. Result subscriptions are shared+refcounted, so two
// sessions on the same terminal share one NATS subscription.
export class LensingHub {
  constructor(cfg) {
    this.cfg = cfg;
    this.nc = null;
    this._natsState = "idle";
    this._warming = null;
    this.sessions = new Map(); // sid -> Session
    this.subs = new Map(); // resultSubject -> { sub, sessions:Set<Session> }
  }

  get natsState() {
    return this._natsState;
  }

  // Establish the single shared NATS connection. Called at startup (pre-warm) and
  // lazily by the first connect if warming was deferred. Concurrency-safe.
  async warm() {
    if (this.nc) return;
    if (this._warming) return this._warming;
    this._warming = (async () => {
      let creds;
      if (this.cfg.natsToken) {
        creds = { natsUrl: this.cfg.natsUrlOverride || "nats://lensing.posrouter.com:4222", natsToken: this.cfg.natsToken };
      } else {
        creds = await fetchNatsCredentials({
          code: this.cfg.participantCode,
          key: this.cfg.participantKey,
          gatewayBaseUrl: this.cfg.gatewayBaseUrl,
        });
      }
      const natsUrl = this.cfg.natsUrlOverride || creds.natsUrl;
      this.nc = await natsConnect({
        servers: natsUrl,
        user: this.cfg.participantCode,
        pass: creds.natsToken,
        name: this.cfg.clientName || "posrouter-web-bridge",
        reconnect: true,
        maxReconnectAttempts: -1,
        waitOnFirstConnect: false,
      });
      this._natsState = "connected";
      this._watch();
    })();
    try {
      await this._warming;
    } finally {
      this._warming = null;
    }
  }

  _watch() {
    (async () => {
      for await (const s of this.nc.status()) {
        if (s.type === "disconnect") {
          this._natsState = "reconnecting";
          this._fanHubState("reconnecting");
        } else if (s.type === "reconnect") {
          this._natsState = "connected";
          this._fanHubState("connected");
        } else if (s.type === "error") {
          // NATS reports permission violations asynchronously — surface to every session.
          for (const sess of this.sessions.values()) sess.emit("natserror", { detail: s.data ?? "error" });
        }
      }
    })().catch(() => {});
    this.nc.closed().then(() => {
      this.nc = null;
      this._natsState = "failed";
      this._fanHubState("failed");
    });
  }

  // Surface hub-level NATS liveness to the browser: only connected lanes care
  // (an idle session has nothing at stake). Without this a NATS outage would
  // leave every session showing "connected" while every publish throws.
  _fanHubState(hubState) {
    for (const sess of this.sessions.values()) sess._onHubState(hubState);
  }

  // Graceful teardown for embedders that create/destroy the bridge in-process
  // (tests, dev-server HMR). Drops every session, then drains the shared NATS
  // connection. Safe to call more than once.
  async close() {
    for (const sid of [...this.sessions.keys()]) this.dropSession(sid);
    const nc = this.nc;
    this.nc = null;
    this._natsState = "idle";
    if (nc) {
      try {
        await nc.drain();
      } catch {
        /* already closing */
      }
    }
  }

  session(sid) {
    let s = this.sessions.get(sid);
    if (!s) {
      s = new Session(this, sid);
      this.sessions.set(sid, s);
    }
    s.touch();
    return s;
  }

  dropSession(sid) {
    const s = this.sessions.get(sid);
    if (!s) return;
    s._release();
    this.sessions.delete(sid);
  }

  // Reap sessions with no live SSE listener that have been idle past ttl — keeps
  // orphaned lane subscriptions from leaking when a browser just closes its tab.
  reapIdle(ttlMs) {
    const cutoff = Date.now() - ttlMs;
    for (const [sid, s] of this.sessions) {
      if (s.sse.size === 0 && s.lastSeen < cutoff) this.dropSession(sid);
    }
  }

  // Shared, refcounted subscription for a result subject. First session on a subject
  // creates the NATS subscription + delivery loop; later ones just join the set.
  _subscribeResult(resultSubject, session) {
    let entry = this.subs.get(resultSubject);
    if (!entry) {
      const sub = this.nc.subscribe(resultSubject);
      entry = { sub, sessions: new Set() };
      this.subs.set(resultSubject, entry);
      (async () => {
        for await (const m of sub) {
          const text = sc.decode(m.data);
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = { raw: text };
          }
          const e = this.subs.get(resultSubject);
          if (!e) continue;
          for (const sess of e.sessions) {
            sess.emit("raw", { subject: m.subject, data: text });
            sess.emit("result", parsed);
          }
        }
      })().catch(() => {});
    }
    entry.sessions.add(session);
  }

  _unsubscribeResult(resultSubject, session) {
    const entry = this.subs.get(resultSubject);
    if (!entry) return;
    entry.sessions.delete(session);
    if (entry.sessions.size === 0) {
      try {
        entry.sub.unsubscribe();
      } catch {
        /* ignore */
      }
      this.subs.delete(resultSubject);
    }
  }
}

// One browser's isolated view: its lane, its result subscription, its SSE listeners.
// Emits (per session): 'state' | 'result' | 'raw' | 'natserror'.
export class Session extends EventEmitter {
  constructor(hub, id) {
    super();
    this.hub = hub;
    this.id = id;
    this.scope = null; // active lane
    this.resultSubject = null;
    this._state = "idle";
    this.lastSeen = Date.now();
    this.sse = new Set(); // live SSE response objects
  }

  get state() {
    return this._state;
  }

  _setState(s) {
    if (this._state === s) return;
    this._state = s;
    this.emit("state", s);
  }

  touch() {
    this.lastSeen = Date.now();
  }

  // Hub-level NATS liveness → this session's state, but only while it holds a
  // lane. Reconnect restores "connected"; a dead connection surfaces "failed"
  // so the browser stops showing green mid-outage.
  _onHubState(hubState) {
    if (!this.scope) return;
    if (hubState === "reconnecting") this._setState("reconnecting");
    else if (hubState === "connected") this._setState("connected");
    else if (hubState === "failed") this._setState("failed");
  }

  addSse(res) {
    this.sse.add(res);
    this.touch();
  }

  removeSse(res) {
    this.sse.delete(res);
    this.touch();
  }

  async connect({ terminalId, merchantId, subMerchantId }) {
    const scope = {
      acquirerCode: this.hub.cfg.acquirerCode,
      merchantId,
      subMerchantId: subMerchantId || null,
      terminalId,
    };
    namespacePrefix(scope); // validate segments before any network work
    await this.hub.warm(); // shared connection; no-op once warm

    const resultSubject = subjects.result(scope);
    if (this.resultSubject && this.resultSubject !== resultSubject) {
      this.hub._unsubscribeResult(this.resultSubject, this);
    }
    this.hub._subscribeResult(resultSubject, this);
    this.resultSubject = resultSubject;
    this.scope = scope;
    this._setState("connected");
    return { subjectPrefix: namespacePrefix(scope), resultSubject };
  }

  _lane(req) {
    const active = this.scope;
    if (!this.hub.nc || !active) throw new LensingError("NOT_CONNECTED", "Connect a lane first");
    if (
      (req.terminalId && req.terminalId !== active.terminalId) ||
      (req.merchantId && req.merchantId !== active.merchantId)
    ) {
      throw new LensingError(
        "LANE_MISMATCH",
        "terminal/merchant must match the connected lane (results only arrive on the subscribed lane)"
      );
    }
    return active;
  }

  publishPay(req) {
    const scope = this._lane(req);
    const { payload, attemptId } = buildPayPayload(this.hub.cfg, { ...req, ...scope });
    const subject = subjects.pay(scope);
    this.hub.nc.publish(subject, sc.encode(JSON.stringify(payload)));
    return { subject, payload, attemptId };
  }

  publishVoid(req) {
    const scope = this._lane(req);
    const { payload, attemptId } = buildVoidPayload(this.hub.cfg, { ...req, ...scope });
    const subject = subjects.voidVerb(scope);
    this.hub.nc.publish(subject, sc.encode(JSON.stringify(payload)));
    return { subject, payload, attemptId };
  }

  publishRefund(req) {
    const scope = this._lane(req);
    const { payload, attemptId } = buildRefundPayload(this.hub.cfg, { ...req, ...scope });
    const subject = subjects.refund(scope);
    this.hub.nc.publish(subject, sc.encode(JSON.stringify(payload)));
    return { subject, payload, attemptId };
  }

  // Status query (NATS request/reply): publish to the query subject with a reply inbox and collect
  // every terminal answer until `timeoutMs`. Mirrors the Android/iOS SDK: terminals that recorded
  // the order answer; unknown orders stay silent, so an empty `answers` means "unknown", not "failed".
  // Resolves with { queryId, orderId, answers } — NOT delivered over the SSE stream.
  async query(req = {}) {
    const lane = this.scope;
    if (!lane) throw new LensingError("NOT_CONNECTED", "call connect() before queryStatus()");
    const orderId = String(req.orderId ?? "").trim();
    if (!orderId) throw new LensingError("VALIDATION", "orderId must not be blank");
    const timeoutMs = Number(req.timeoutMs) > 0 ? Number(req.timeoutMs) : 5000;
    const operation = req.operation ? String(req.operation).trim().toLowerCase() : null;
    if (operation && operation !== "pay" && operation !== "refund") {
      throw new LensingError("VALIDATION", "operation must be 'pay' or 'refund'");
    }
    const target = req.terminalId ? String(req.terminalId).trim() : "";
    if (target === BROADCAST_TERMINAL_ID) {
      throw new LensingError("VALIDATION", `terminalId '${BROADCAST_TERMINAL_ID}' is reserved; omit to broadcast`);
    }
    const isBroadcast = target === "";
    const subMerchantId = isBroadcast ? null : (req.subMerchantId || lane.subMerchantId || null);
    const scope = {
      acquirerCode: this.hub.cfg.acquirerCode,
      merchantId: lane.merchantId,
      subMerchantId,
      terminalId: isBroadcast ? BROADCAST_TERMINAL_ID : target,
    };
    const queryId = crypto.randomUUID();
    const payload = {
      queryId,
      orderId,
      acquirerCode: scope.acquirerCode,
      merchantId: scope.merchantId,
      terminalId: scope.terminalId,
      requestedBy: this.hub.cfg.participantCode,
      requestedAt: Date.now(),
    };
    if (req.attemptId) payload.attemptId = String(req.attemptId).trim();
    if (operation) payload.operation = operation;
    if (subMerchantId) payload.subMerchantId = subMerchantId;

    const subject = subjects.query(scope);
    const inbox = createInbox();
    const sub = this.hub.nc.subscribe(inbox);
    const answers = new Map();
    const collector = (async () => {
      for await (const m of sub) {
        const text = sc.decode(m.data);
        if (!text) continue; // empty = 503 "no responders" status, not an answer
        let ans;
        try { ans = JSON.parse(text); } catch { continue; }
        if (!ans.orderId || String(ans.orderId).toLowerCase() !== orderId.toLowerCase()) continue;
        if (ans.metadata?.queryId && ans.metadata.queryId !== queryId) continue;
        const key = `${ans.terminalId || ""}|${ans.orderId || ""}|${ans.attemptId || ""}`;
        if (!answers.has(key)) answers.set(key, ans);
      }
    })();
    this.hub.nc.publish(subject, sc.encode(JSON.stringify(payload)), { reply: inbox });
    await new Promise((r) => setTimeout(r, timeoutMs));
    try { sub.unsubscribe(); } catch { /* already drained */ }
    await collector.catch(() => {});
    const list = [...answers.values()].sort(
      (a, b) => (Number(a.metadata?.finalizedAt) || 0) - (Number(b.metadata?.finalizedAt) || 0)
    );
    return { subject, queryId, orderId, answers: list };
  }

  // User-initiated disconnect: drop the lane, keep the (now idle) session shell.
  close() {
    if (this.resultSubject) this.hub._unsubscribeResult(this.resultSubject, this);
    this.resultSubject = null;
    this.scope = null;
    this._setState("idle");
  }

  // Full teardown (session reaped): release lane + close any SSE streams.
  _release() {
    if (this.resultSubject) this.hub._unsubscribeResult(this.resultSubject, this);
    this.resultSubject = null;
    this.scope = null;
    for (const res of this.sse) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    this.sse.clear();
    this.removeAllListeners();
  }
}
