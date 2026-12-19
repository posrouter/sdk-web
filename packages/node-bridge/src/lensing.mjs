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
import { connect as tcpConnect, StringCodec, createInbox } from "nats";
import { connect as wsConnect } from "nats.ws";
import WebSocket from "ws";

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
  constructor(code, message, extra) {
    super(message);
    this.code = code;
    if (extra) Object.assign(this, extra);
  }
}

// The Gateway (or an override) decides the address: nats:// is TCP, wss:// goes through the TLS proxy.
// The `ws` package is used on every Node version because, unlike the built-in WebSocket, it can drop a
// connection without first delivering what is still queued.
export function dialNats(options) {
  if (!/^wss?:\/\//i.test(options.servers)) return tcpConnect(options);
  return wsConnect({
    ...options,
    wsFactory: async (url) => ({
      socket: new WebSocket(url, { handshakeTimeout: 10 * 1000 }),
      encrypted: /^wss:/i.test(url),
    }),
  });
}

const HOUR = 60 * 60 * 1000;
const FINAL = new Set(["approved", "declined", "cancelled"]);
const EVENT_BUFFER = 200;

// ── Hub: ONE shared NATS connection (participant identity), many isolated sessions ──
// Every browser gets its own Session — its own lane and SSE listeners — over a single
// warm participant connection.
//
// Money rules, the reason this is more than a relay:
//   • Nothing is ever queued. With the link down a verb fails at once (NOT_CONNECTED = nothing
//     was sent). The NATS client's own reconnect is OFF: a dead connection is thrown away and
//     the hub dials a fresh one, so a half-sent pay cannot come back to life later.
//   • "Sent" means the broker confirmed it. If it did not: SEND_UNCONFIRMED = outcome UNKNOWN.
//   • The hub, not the browser, follows every pay/refund to its result. It keeps listening after
//     the page is gone, and after an outage asks the terminal for whatever it missed.
//   • Silence is never turned into a decline.
export class LensingHub {
  /**
   * @param {object} cfg
   * @param {object} [hooks]
   * @param {(txn) => any} [hooks.onBeforeSend]  Awaited before a pay/refund leaves; throw to stop it (store it here).
   * @param {(type, txn, result?) => any} [hooks.onTxn]  sent | not_sent | unconfirmed | claimed | result
   */
  constructor(cfg, hooks = {}) {
    this.cfg = cfg;
    this.hooks = hooks;
    this.nc = null;
    this._natsState = "idle";
    this._warming = null;
    this._redialTimer = null;
    this._closing = false;
    this.sessions = new Map(); // sid -> Session
    this.lanes = new Map(); // namespace prefix -> { scope, sessions:Set<Session>, subs }
    this.txns = new Map(); // txn key -> txn
    this._sweeper = setInterval(() => this._sweep(), 60 * 1000);
    this._sweeper.unref?.();
  }

  get natsState() {
    return this._natsState;
  }

  // ── connection ──────────────────────────────────────────────────────────
  // Establish the shared connection. Called at startup (pre-warm) and lazily by the first connect.
  async warm() {
    if (this._closing) throw new LensingError("NOT_CONNECTED", "bridge is shutting down");
    if (this._isLive()) return;
    if (this._warming) return this._warming;
    this._warming = this._dial();
    try {
      await this._warming;
    } finally {
      this._warming = null;
    }
  }

  async _dial() {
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
    const nc = await dialNats({
      servers: this.cfg.natsUrlOverride || creds.natsUrl,
      user: this.cfg.participantCode,
      pass: creds.natsToken,
      name: this.cfg.clientName || "posrouter-web-bridge",
      reconnect: false, // see "Nothing is ever queued" above
      pingInterval: 15 * 1000,
      maxPingOut: 2,
    });
    if (this._closing) {
      await nc.close();
      throw new LensingError("NOT_CONNECTED", "bridge is shutting down");
    }
    this.nc = nc;
    for (const lane of this.lanes.values()) this._openLane(lane);
    this._watch(nc);
    this._setHubState("connected");
    this._reconcileOpen();
  }

  _isLive() {
    const nc = this.nc;
    // protocol.connected turns false the moment the socket drops, before any status event.
    return Boolean(nc && !nc.isClosed() && nc.protocol?.connected !== false);
  }

  _watch(nc) {
    (async () => {
      for await (const s of nc.status()) {
        // NATS reports permission violations asynchronously — surface to every session.
        if (s.type === "error") for (const sess of this.sessions.values()) sess.push("natserror", { detail: s.data ?? "error" });
      }
    })().catch(() => {});
    nc.closed().then(() => {
      if (this.nc !== nc) return;
      this.nc = null;
      for (const lane of this.lanes.values()) lane.subs = null;
      if (this._closing) return;
      this._setHubState("reconnecting");
      this._redial(0);
    });
  }

  _redial(attempt) {
    const min = this.cfg.redialMinMs ?? 250;
    const max = this.cfg.redialMaxMs ?? 10 * 1000;
    const wait = Math.min(max, min * 2 ** attempt) * (0.75 + Math.random() / 2);
    this._redialTimer = setTimeout(() => {
      this.warm().catch(() => {
        if (!this._closing) this._redial(Math.min(attempt + 1, 10));
      });
    }, wait);
    this._redialTimer.unref?.();
  }

  // Without this a NATS outage would leave every page showing "connected".
  _setHubState(state) {
    this._natsState = state;
    for (const sess of this.sessions.values()) sess._onHubState(state);
  }

  // Graceful teardown for embedders that create/destroy the bridge in-process. Safe to call twice.
  async close() {
    this._closing = true;
    clearInterval(this._sweeper);
    clearTimeout(this._redialTimer);
    for (const t of this.txns.values()) clearTimeout(t.chaseTimer);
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

  // ── sessions ────────────────────────────────────────────────────────────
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

  // Reap sessions with no live SSE listener that have been idle past ttl. Their payments are
  // followed by the hub, so this never loses a result.
  reapIdle(ttlMs) {
    const cutoff = Date.now() - ttlMs;
    for (const [sid, s] of this.sessions) {
      if (s.sse.size === 0 && s.lastSeen < cutoff) this.dropSession(sid);
    }
  }

  // ── lanes ───────────────────────────────────────────────────────────────
  _lane(scope) {
    const prefix = namespacePrefix(scope);
    let lane = this.lanes.get(prefix);
    if (!lane) {
      lane = { prefix, scope, sessions: new Set(), subs: null };
      this.lanes.set(prefix, lane);
      if (this._isLive()) this._openLane(lane);
    }
    return lane;
  }

  _openLane(lane) {
    const listen = (subject, handle) => {
      const sub = this.nc.subscribe(subject);
      (async () => {
        for await (const m of sub) {
          let parsed;
          try {
            parsed = JSON.parse(sc.decode(m.data));
          } catch {
            continue;
          }
          if (parsed && typeof parsed === "object") handle(parsed);
        }
      })().catch(() => {});
      return sub;
    };
    lane.subs = [
      listen(subjects.result(lane.scope), (r) => this._onResult(lane, r)),
      listen(subjects.claimed(lane.scope), (c) => this._onClaimed(lane, c)),
    ];
  }

  // A lane stays open while a page is on it OR one of its payments may still produce a result.
  _releaseLane(lane) {
    if (lane.sessions.size > 0) return;
    const now = Date.now();
    for (const t of this.txns.values()) if (t.prefix === lane.prefix && t.watchUntil > now) return;
    for (const sub of lane.subs || []) {
      try {
        sub.unsubscribe();
      } catch {
        /* connection already gone */
      }
    }
    this.lanes.delete(lane.prefix);
  }

  _sweep() {
    const now = Date.now();
    const keep = this.cfg.retainMs ?? 24 * HOUR;
    for (const [key, t] of this.txns) if (t.watchUntil <= now && now - t.updatedAt > keep) this.txns.delete(key);
    for (const lane of [...this.lanes.values()]) this._releaseLane(lane);
  }

  // ── payments ────────────────────────────────────────────────────────────
  _newTxn(kind, scope, rec) {
    const now = Date.now();
    return {
      key: `${namespacePrefix(scope)}|${kind}|${rec.orderId}|${rec.attemptId}`,
      prefix: namespacePrefix(scope),
      kind,
      scope,
      orderId: rec.orderId,
      attemptId: rec.attemptId,
      amount: rec.amount,
      currency: rec.currency,
      status: "sending", // sending | sent | unconfirmed | claimed | approved | declined | cancelled | error
      sentAt: rec.sentAt ?? now,
      claimedAt: null,
      updatedAt: now,
      watchUntil: now + (this.cfg.watchMs ?? 24 * HOUR),
      result: null,
      sids: new Set(),
    };
  }

  async _send(kind, session, scope, subject, payload, attemptId) {
    this._requireLive();
    const txn = this._newTxn(kind, scope, { ...payload, attemptId });
    const existing = this.txns.get(txn.key);
    if (existing) {
      // A double click, or a page that forgot it already asked. Sending again could charge twice.
      throw new LensingError(
        "DUPLICATE_ATTEMPT",
        `${kind} ${payload.orderId} attempt ${attemptId} was already sent; check it, or use a new attemptId`,
        { payment: publicTxn(existing) }
      );
    }
    this.txns.set(txn.key, txn); // reserved before the first await, so two clicks cannot both pass
    txn.sids.add(session.id);
    this._lane(scope);
    const abandon = () => {
      this.txns.delete(txn.key);
      const lane = this.lanes.get(txn.prefix);
      if (lane) this._releaseLane(lane);
    };
    if (this.hooks.onBeforeSend) {
      try {
        await this.hooks.onBeforeSend(publicTxn(txn));
      } catch (e) {
        abandon();
        console.error(`[posrouter] onBeforeSend stopped ${kind} ${payload.orderId}: ${e?.message || e}`);
        throw new LensingError("NOT_RECORDED", "the payment could not be recorded, so it was not sent");
      }
    }
    try {
      await this._publish(subject, payload);
    } catch (e) {
      if (e.code !== "SEND_UNCONFIRMED") {
        abandon(); // never left this process: the same attempt may be tried again
        this._notify("not_sent", txn);
        throw e;
      }
      if (txn.status === "sending") this._update(txn, "unconfirmed");
      this._notify("unconfirmed", txn);
      e.payment = publicTxn(txn);
      throw e;
    }
    if (txn.status === "sending") this._update(txn, "sent"); // a fast terminal may have answered already
    this._notify("sent", txn);
  }

  _requireLive() {
    if (!this._isLive()) throw new LensingError("NOT_CONNECTED", "not connected to the terminal network — nothing was sent");
  }

  // Publish and wait until the broker has it.
  async _publish(subject, payload) {
    this._requireLive();
    const nc = this.nc;
    nc.publish(subject, sc.encode(JSON.stringify(payload)));
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), this.cfg.confirmMs ?? 5000);
    });
    const closed = nc.closed().then(() => Promise.reject(new Error("closed")));
    closed.catch(() => {});
    try {
      await Promise.race([nc.flush(), timeout, closed]);
    } catch {
      // Drop the link with a reset so bytes still sitting in the socket cannot arrive later.
      const socket = nc.protocol?.transport?.socket;
      if (socket?.terminate) socket.terminate();
      else socket?.resetAndDestroy?.();
      nc.close().catch(() => {});
      throw new LensingError("SEND_UNCONFIRMED", "the connection failed while sending — the terminal may or may not have it");
    } finally {
      clearTimeout(timer);
    }
  }

  _update(txn, status) {
    txn.status = status;
    txn.updatedAt = Date.now();
  }

  _notify(type, txn, result) {
    if (!this.hooks.onTxn) return;
    Promise.resolve()
      .then(() => this.hooks.onTxn(type, publicTxn(txn), result))
      .catch((e) => console.error(`[posrouter] onTxn(${type}) failed for ${txn.orderId}: ${e?.message || e}`));
  }

  // The attempt id decides. Only a message without one falls back to the newest attempt of the order.
  _match(lane, msg) {
    if (!msg.orderId) return null;
    const orderId = String(msg.orderId).toLowerCase();
    let newest = null;
    for (const t of this.txns.values()) {
      if (t.prefix !== lane.prefix || String(t.orderId).toLowerCase() !== orderId) continue;
      if (msg.attemptId) {
        if (t.attemptId === msg.attemptId) return t;
      } else if (!newest || t.sentAt >= newest.sentAt) newest = t;
    }
    return msg.attemptId ? null : newest;
  }

  _onClaimed(lane, msg) {
    const txn = this._match(lane, msg);
    if (!txn || txn.claimedAt) return;
    txn.claimedAt = Date.now();
    if (["sending", "sent", "unconfirmed"].includes(txn.status)) this._update(txn, "claimed");
    this._deliver(txn, "claimed", { orderId: txn.orderId, attemptId: txn.attemptId });
    this._notify("claimed", txn);
  }

  // Other initiators (e.g. a till) share the terminal's result subject: a result that is not for one
  // of our payments is dropped, never shown to a page.
  _onResult(lane, msg) {
    const txn = this._match(lane, msg);
    if (!txn) return;
    const status = String(msg.status ?? "").toLowerCase();
    if (!FINAL.has(status) && status !== "error") return;
    // An approval is the last word: a late "cancelled" must not hide taken money. The other way round
    // (cancelled, then approved) is real — a void can lose the race — and is passed on.
    if (txn.status === "approved" || (txn.status === status && sameResult(txn.result, msg))) return;
    txn.result = msg;
    this._update(txn, status);
    const now = Date.now();
    txn.watchUntil = status === "approved" ? now : Math.max(now + (this.cfg.lateMs ?? HOUR), status === "error" ? txn.watchUntil : 0);
    this._deliver(txn, "raw", { subject: subjects.result(lane.scope), data: JSON.stringify(msg) });
    this._deliver(txn, "result", msg);
    this._notify("result", txn, msg);
  }

  _deliver(txn, event, data) {
    for (const sid of txn.sids) this.sessions.get(sid)?.push(event, data);
  }

  // Results published while we were offline are gone from core NATS: ask for them. The terminal may
  // come back later than we do, so keep asking (5 s, 10 s, 20 s … 5 min) until there is a result.
  _reconcileOpen() {
    const now = Date.now();
    for (const t of this.txns.values()) {
      if (t.watchUntil > now && !FINAL.has(t.status) && t.status !== "sending") this._chase(t, 0);
    }
  }

  async _chase(txn, attempt) {
    clearTimeout(txn.chaseTimer);
    await this._reconcile(txn).catch(() => {});
    // Link gone again: the next reconnect starts over.
    if (this._closing || !this._isLive() || FINAL.has(txn.status) || txn.watchUntil <= Date.now()) return;
    clearTimeout(txn.chaseTimer);
    const wait = Math.min(5 * 60 * 1000, (this.cfg.chaseMs ?? 5000) * 2 ** attempt);
    txn.chaseTimer = setTimeout(() => this._chase(txn, Math.min(attempt + 1, 10)), wait);
    txn.chaseTimer.unref?.();
  }

  async _reconcile(txn) {
    const { answers } = await this.query(txn.scope, {
      orderId: txn.orderId,
      terminalId: txn.scope.terminalId,
      subMerchantId: txn.scope.subMerchantId,
      operation: txn.kind,
      timeoutMs: this.cfg.reconcileMs ?? 5000,
    });
    const lane = this._lane(txn.scope);
    for (const a of answers) this._onResult(lane, a);
  }

  /**
   * Follow a payment this process did not send itself — after a restart, hand back every stored
   * payment without a result. It is listened for again and the terminal is asked until it answers.
   */
  async resume({ kind = "pay", terminalId, merchantId, subMerchantId, orderId, attemptId, amount, currency, sentAt }) {
    const scope = this.scopeOf({ terminalId, merchantId, subMerchantId });
    const id = attemptId || (kind === "refund" ? `${orderId}#refund` : defaultAttemptId(orderId));
    let txn = this._newTxn(kind, scope, { orderId, attemptId: id, amount, currency, sentAt });
    if (this.txns.has(txn.key)) txn = this.txns.get(txn.key);
    else {
      txn.status = "unconfirmed";
      this.txns.set(txn.key, txn);
      this._lane(scope);
    }
    await this.warm();
    if (!FINAL.has(txn.status)) await this._chase(txn, 0);
    return publicTxn(txn);
  }

  scopeOf({ terminalId, merchantId, subMerchantId }) {
    const scope = { acquirerCode: this.cfg.acquirerCode, merchantId, subMerchantId: subMerchantId || null, terminalId };
    namespacePrefix(scope); // validates the segments
    return scope;
  }

  // Status query (NATS request/reply): publish with a reply inbox and collect every terminal answer
  // until `timeoutMs`. Unknown orders stay silent, so empty `answers` means "unknown", not "failed".
  async query(lane, req = {}) {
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
    const subMerchantId = isBroadcast ? null : req.subMerchantId || lane.subMerchantId || null;
    const scope = {
      acquirerCode: this.cfg.acquirerCode,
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
      requestedBy: this.cfg.participantCode,
      requestedAt: Date.now(),
    };
    if (req.attemptId) payload.attemptId = String(req.attemptId).trim();
    if (operation) payload.operation = operation;
    if (subMerchantId) payload.subMerchantId = subMerchantId;

    this._requireLive();
    const subject = subjects.query(scope);
    const inbox = createInbox();
    const sub = this.nc.subscribe(inbox);
    const answers = new Map();
    const collector = (async () => {
      for await (const m of sub) {
        const text = sc.decode(m.data);
        if (!text) continue; // empty = 503 "no responders" status, not an answer
        let ans;
        try {
          ans = JSON.parse(text);
        } catch {
          continue;
        }
        if (!ans.orderId || String(ans.orderId).toLowerCase() !== orderId.toLowerCase()) continue;
        if (ans.metadata?.queryId && ans.metadata.queryId !== queryId) continue;
        const key = `${ans.terminalId || ""}|${ans.orderId || ""}|${ans.attemptId || ""}`;
        if (!answers.has(key)) answers.set(key, ans);
      }
    })();
    this.nc.publish(subject, sc.encode(JSON.stringify(payload)), { reply: inbox });
    await new Promise((r) => setTimeout(r, timeoutMs));
    try {
      sub.unsubscribe();
    } catch {
      /* already drained */
    }
    await collector.catch(() => {});
    const list = [...answers.values()].sort(
      (a, b) => (Number(a.metadata?.finalizedAt) || 0) - (Number(b.metadata?.finalizedAt) || 0)
    );
    return { subject, queryId, orderId, answers: list };
  }
}

function sameResult(a, b) {
  return (a?.transactionId ?? null) === (b?.transactionId ?? null) && (a?.message ?? null) === (b?.message ?? null);
}

// What hosts and pages get to see of a payment (no session ids, no internals).
function publicTxn(t) {
  return {
    kind: t.kind,
    terminalId: t.scope.terminalId,
    merchantId: t.scope.merchantId,
    subMerchantId: t.scope.subMerchantId,
    orderId: t.orderId,
    attemptId: t.attemptId,
    amount: t.amount,
    currency: t.currency,
    status: t.status,
    sentAt: t.sentAt,
    claimedAt: t.claimedAt,
    updatedAt: t.updatedAt,
    result: t.result,
  };
}

// One browser's isolated view: its lane and its SSE listeners.
// Emits: 'state' | 'claimed' | 'result' | 'raw' | 'natserror', plus 'event' { id, event, data } for
// everything, numbered so a reconnecting stream can ask for what it missed.
export class Session extends EventEmitter {
  constructor(hub, id) {
    super();
    this.hub = hub;
    this.id = id;
    this.scope = null; // active lane
    this._state = "idle";
    this.lastSeen = Date.now();
    this.sse = new Set(); // live SSE response objects
    this.epoch = crypto.randomBytes(4).toString("hex");
    this.seq = 0;
    this.buffer = [];
  }

  get state() {
    return this._state;
  }

  get cursor() {
    return `${this.epoch}-${this.seq}`;
  }

  push(event, data) {
    if (event !== "state") {
      this.seq += 1;
      this.buffer.push({ id: this.cursor, seq: this.seq, event, data });
      if (this.buffer.length > EVENT_BUFFER) this.buffer.shift();
    }
    this.emit("event", { id: this.cursor, event, data });
    this.emit(event, event === "state" ? data.state : data);
  }

  // Events after `lastEventId`. An id from an earlier life of this session gets all we have.
  since(lastEventId) {
    if (!lastEventId) return [];
    const [epoch, seq] = String(lastEventId).split("-");
    return epoch === this.epoch ? this.buffer.filter((e) => e.seq > Number(seq)) : [...this.buffer];
  }

  _setState(s) {
    if (this._state === s) return;
    this._state = s;
    this.push("state", { state: s });
  }

  touch() {
    this.lastSeen = Date.now();
  }

  // Hub-level NATS liveness → this session's state, but only while it holds a lane.
  _onHubState(hubState) {
    if (this.scope) this._setState(hubState);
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
    const scope = this.hub.scopeOf({ terminalId, merchantId, subMerchantId });
    await this.hub.warm(); // shared connection; no-op once warm
    this._leave();
    const lane = this.hub._lane(scope);
    lane.sessions.add(this);
    this.scope = scope;
    this._setState("connected");
    return {
      subjectPrefix: lane.prefix,
      resultSubject: subjects.result(scope),
      lane: { terminalId: scope.terminalId, merchantId: scope.merchantId, subMerchantId: scope.subMerchantId },
    };
  }

  _leave() {
    if (!this.scope) return;
    const lane = this.hub.lanes.get(namespacePrefix(this.scope));
    this.scope = null;
    if (!lane) return;
    lane.sessions.delete(this);
    this.hub._releaseLane(lane);
  }

  _lane(req) {
    const active = this.scope;
    if (!active) throw new LensingError("NOT_CONNECTED", "Connect a lane first");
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

  // Resolves once the broker has the request. Rejects with NOT_CONNECTED / NOT_RECORDED (nothing was
  // sent), DUPLICATE_ATTEMPT (already sent earlier) or SEND_UNCONFIRMED (unknown — do not charge again).
  async publishPay(req) {
    const scope = this._lane(req);
    const { payload, attemptId } = buildPayPayload(this.hub.cfg, { ...req, ...scope });
    const subject = subjects.pay(scope);
    await this.hub._send("pay", this, scope, subject, payload, attemptId);
    return { subject, payload, attemptId };
  }

  async publishRefund(req) {
    const scope = this._lane(req);
    const { payload, attemptId } = buildRefundPayload(this.hub.cfg, { ...req, ...scope });
    const subject = subjects.refund(scope);
    await this.hub._send("refund", this, scope, subject, payload, attemptId);
    return { subject, payload, attemptId };
  }

  // Asks the terminal to stop. NOT a result: the payment's own result still decides.
  async publishVoid(req) {
    const scope = this._lane(req);
    const { payload, attemptId } = buildVoidPayload(this.hub.cfg, { ...req, ...scope });
    const subject = subjects.voidVerb(scope);
    await this.hub._publish(subject, payload);
    return { subject, payload, attemptId };
  }

  // What the bridge knows about a payment on this lane (newest attempt unless one is named), or null.
  // Asking also subscribes this page to it, so a reopened page still gets the result.
  payment({ orderId, attemptId, kind = "pay" }) {
    const prefix = namespacePrefix(this._lane({}));
    let found = null;
    for (const t of this.hub.txns.values()) {
      if (t.prefix !== prefix || t.kind !== kind || t.orderId !== orderId) continue;
      if (attemptId ? t.attemptId === attemptId : !found || t.sentAt >= found.sentAt) found = t;
    }
    if (!found) return null;
    found.sids.add(this.id);
    return publicTxn(found);
  }

  async query(req = {}) {
    if (!this.scope) throw new LensingError("NOT_CONNECTED", "call connect() before queryStatus()");
    return this.hub.query(this.scope, req);
  }

  // User-initiated disconnect: drop the lane, keep the (now idle) session shell.
  close() {
    this._leave();
    this._setState("idle");
  }

  // Full teardown (session reaped): release lane + close any SSE streams.
  _release() {
    this._leave();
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
