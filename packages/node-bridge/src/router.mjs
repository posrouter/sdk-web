// createBridgeRouter — the reusable A-side bridge as a mountable Express router.
//
// Extracted from demo-website/server/index.mjs. The demo's access gate, audit
// ring, and dotenv loader were app-specific glue and did NOT belong in the SDK;
// they are gone from here. What remains is the pure bridge: one shared NATS
// connection (via LensingHub), one isolated Session per browser, exposed over
// REST + SSE. The host app supplies config and (optionally) an audit hook, and
// mounts this wherever it likes:
//
//   import express from "express";
//   import { createBridgeRouter } from "@posrouter/node-bridge";
//   const app = express();
//   app.use("/api", createBridgeRouter({ config: {...} }));
//
// Auth is the HOST's job — mount your own gate before this router. The bridge
// holds the participant key and can drive real terminals; never expose it
// unauthenticated on a public origin.

import crypto from "node:crypto";
import express from "express";
import { LensingHub, LensingError } from "./lensing.mjs";

const DEFAULT_SID_COOKIE = "pr_sid";
const DEFAULT_REAP_MS = 15 * 60 * 1000; // drop tab-closed sessions idle > 15 min

/**
 * @param {object} opts
 * @param {object} opts.config              Bridge config (see .env.example / README).
 * @param {(req) => string} [opts.resolveSessionId]  Override how a browser session id
 *        is derived. Default: `req.sid`, else a `pr_sid` cookie (set if absent).
 * @param {(entry) => void} [opts.onAudit]  Called after every pay/void/refund with
 *        { t, sid, action, terminalId, merchantId, orderId, attemptId, amount, subject }.
 * @param {(req) => ({terminalId, merchantId, subMerchantId?}|null|Promise)} [opts.resolveLane]
 *        Decide on the SERVER which terminal this request may drive (e.g. from your register ↔ terminal
 *        pairing). The page then cannot choose one. Return null to refuse. Asked again on every verb, so
 *        a removed pairing stops working at once.
 * @param {(payment) => any} [opts.onBeforeSend]  Awaited before a pay/refund leaves. Store it here; if this
 *        throws, nothing is sent.
 * @param {(type, payment, result?) => any} [opts.onTxn]  sent | not_sent | unconfirmed | claimed | result.
 *        Called whether or not a page is still open. Save results here.
 * @param {string} [opts.sidCookie]         Session-id cookie name (default "pr_sid").
 * @param {number} [opts.reapIdleMs]        Idle-session reap TTL (default 15 min).
 * @param {boolean} [opts.prewarm]          Warm the NATS connection at mount (default true).
 * @returns {import("express").Router} router — with `.lensingHub` attached for advanced use.
 */
export function createBridgeRouter(opts = {}) {
  const cfg = normalizeConfig(opts.config || {});
  const sidCookie = opts.sidCookie || DEFAULT_SID_COOKIE;
  const resolveSessionId = opts.resolveSessionId || defaultResolveSessionId(sidCookie);
  const onAudit = typeof opts.onAudit === "function" ? opts.onAudit : null;

  // One shared NATS connection (participant identity), one Session per browser.
  const hub = new LensingHub(cfg, { onBeforeSend: opts.onBeforeSend, onTxn: opts.onTxn });
  const reaper = setInterval(() => hub.reapIdle(opts.reapIdleMs || DEFAULT_REAP_MS), 60 * 1000);
  reaper.unref?.();

  const router = express.Router();
  router.lensingHub = hub;
  router.use(express.json());

  // Ensure every request carries a NON-EMPTY session id (req.sid) before any
  // handler runs. A blank/undefined sid would merge every browser into one
  // shared session (cross-talk of lanes and results), so reject it outright —
  // this guards a host that supplies a broken custom resolveSessionId.
  router.use((req, res, next) => {
    const sid = resolveSessionId(req, res);
    if (typeof sid !== "string" || sid.trim() === "") {
      return res.status(400).json({ error: "could not resolve a session id", code: "NO_SESSION" });
    }
    req.sid = sid;
    next();
  });

  // Config the browser is allowed to know — never the key. Just UI defaults +
  // whether the server is actually able to connect.
  router.get("/config", (_req, res) => {
    res.json({
      defaults: {
        terminalId: opts.resolveLane ? "" : cfg.defaultTerminalId,
        merchantId: opts.resolveLane ? "" : cfg.defaultMerchantId,
        currency: cfg.currency,
        acquirerCode: cfg.acquirerCode,
        participantCode: cfg.participantCode,
      },
      laneFromServer: Boolean(opts.resolveLane),
      keyConfigured: Boolean(cfg.participantKey || cfg.natsToken),
      natsState: hub.natsState,
    });
  });

  // The lane the server allows this request, or null when the host left the choice to the page.
  async function serverLane(req) {
    if (!opts.resolveLane) return null;
    const lane = await opts.resolveLane(req);
    if (!lane || !nonBlank(lane.terminalId) || !nonBlank(lane.merchantId)) {
      throw new LensingError("LANE_FORBIDDEN", "no terminal is paired for this request");
    }
    return { terminalId: lane.terminalId, merchantId: lane.merchantId, subMerchantId: lane.subMerchantId || null };
  }

  // Session for a verb, after re-checking that it still sits on the lane the server allows.
  async function laneSession(req) {
    const session = hub.session(req.sid);
    const lane = await serverLane(req);
    const at = session.scope;
    if (lane && at && ["terminalId", "merchantId", "subMerchantId"].some((k) => (at[k] || null) !== lane[k])) {
      throw new LensingError("LANE_MISMATCH", "the paired terminal has changed — connect again");
    }
    return session;
  }

  // SSE stream: state | claimed | result | raw | natserror for this browser's session.
  router.get("/events", (req, res) => {
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.flushHeaders?.();
    const session = hub.session(req.sid);
    // Every event carries an id; a reconnecting EventSource sends the last one back (Last-Event-ID)
    // and gets what it missed.
    const write = (e) => res.write(`id: ${e.id}\nevent: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
    const missed = session.since(req.headers["last-event-id"]);
    missed.forEach(write);
    write({ id: session.cursor, event: "state", data: { state: session.state } });
    session.on("event", write);
    session.addSse(res);
    const ping = setInterval(() => res.write(": ping\n\n"), 25000);
    req.on("close", () => {
      clearInterval(ping);
      session.off("event", write);
      session.removeSse(res);
    });
  });

  router.post("/connect", async (req, res) => {
    try {
      if (!cfg.participantKey && !cfg.natsToken) {
        return res.status(400).json({ error: "participantKey (or natsToken) not configured on the bridge", code: "NOT_CONFIGURED" });
      }
      const lane = await serverLane(req);
      const asked = req.body || {};
      if (lane && ["terminalId", "merchantId"].some((k) => nonBlank(asked[k]) && asked[k] !== lane[k])) {
        throw new LensingError("LANE_MISMATCH", "the terminal is chosen by the server");
      }
      const { terminalId, merchantId, subMerchantId } = lane || asked;
      if (!nonBlank(terminalId) || !nonBlank(merchantId)) {
        return res.status(400).json({ error: "terminalId and merchantId are required", code: "VALIDATION" });
      }
      const info = await hub.session(req.sid).connect({ terminalId, merchantId, subMerchantId });
      res.json({ ok: true, ...info });
    } catch (e) {
      sendErr(res, e);
    }
  });

  router.post("/pay", async (req, res) => {
    try {
      const txn = normalizeTxn(req.body);
      const bad = validateTxn(txn, { requireAmount: true });
      if (bad) return res.status(400).json({ error: bad, code: "VALIDATION" });
      const sent = await (await laneSession(req)).publishPay(txn);
      emitAudit(onAudit, req, "pay", sent);
      res.json({ ok: true, ...sent });
    } catch (e) {
      sendErr(res, e);
    }
  });

  router.post("/void", async (req, res) => {
    try {
      const txn = normalizeTxn(req.body);
      const bad = validateTxn(txn, { requireAmount: false });
      if (bad) return res.status(400).json({ error: bad, code: "VALIDATION" });
      const sent = await (await laneSession(req)).publishVoid(txn);
      emitAudit(onAudit, req, "void", sent);
      res.json({ ok: true, ...sent });
    } catch (e) {
      sendErr(res, e);
    }
  });

  router.post("/refund", async (req, res) => {
    try {
      const txn = normalizeTxn(req.body);
      const bad = validateTxn(txn, { requireAmount: true });
      if (bad) return res.status(400).json({ error: bad, code: "VALIDATION" });
      const sent = await (await laneSession(req)).publishRefund(txn);
      emitAudit(onAudit, req, "refund", sent);
      res.json({ ok: true, ...sent });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // What the bridge already knows about a payment on this lane — for a page that was closed or reloaded.
  // `payment: null` = this bridge has no record of it; that is not "not charged".
  router.post("/payment", async (req, res) => {
    try {
      const { orderId, attemptId, kind } = req.body || {};
      if (!nonBlank(orderId)) return res.status(400).json({ error: "orderId is required", code: "VALIDATION" });
      const payment = (await laneSession(req)).payment({ orderId: String(orderId).trim(), attemptId, kind });
      res.json({ ok: true, payment });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // Status query (reconcile a lost pay/refund). NATS request/reply, not the SSE stream: the answers
  // come back in THIS response. Empty `answers` = unknown (no terminal recorded the order), not failed.
  router.post("/query", async (req, res) => {
    try {
      const session = await laneSession(req);
      const result = await session.query(opts.resolveLane ? { ...req.body, ...session.scope } : req.body || {});
      emitAudit(onAudit, req, "query", { subject: result.subject, orderId: result.orderId });
      res.json({ ok: true, ...result });
    } catch (e) {
      sendErr(res, e);
    }
  });

  router.post("/disconnect", (req, res) => {
    hub.session(req.sid).close();
    res.json({ ok: true });
  });

  if (opts.prewarm !== false && (cfg.participantKey || cfg.natsToken)) {
    // Pre-warm the shared NATS connection so the first Connect is subscribe-only.
    // Skip entirely when unconfigured — no point hitting the gateway with no key.
    hub.warm().catch((e) => {
      // Deferred; connects lazily on first use. Surface it though — a wrong key
      // would otherwise stay invisible until the first /connect fails.
      console.warn(`[posrouter] NATS pre-warm deferred: ${e?.message || e}`);
    });
  }

  // Graceful teardown for in-process reloads (tests, HMR). Without this, each
  // createBridgeRouter() leaks a NATS connection (reconnect forever) + a reaper.
  router.dispose = async () => {
    clearInterval(reaper);
    await hub.close();
  };

  return router;
}

// ── config ──────────────────────────────────────────────────────────────────
export function normalizeConfig(c) {
  return {
    participantCode: (c.participantCode || "GPOS").trim(),
    // Trim: a trailing newline from an env file silently breaks the /init HMAC.
    participantKey: (c.participantKey || "").trim(),
    gatewayBaseUrl: c.gatewayBaseUrl || "https://gateway.posrouter.com",
    acquirerCode: (c.acquirerCode || "SUPY").trim(),
    targetPackageName: c.targetPackageName || "ezypay.com.globe.cardpos",
    targetScheme: c.targetScheme || "ezypos://",
    currency: c.currency || "NZD",
    natsUrlOverride: c.natsUrlOverride || "",
    natsToken: c.natsToken || "", // optional out-of-band token (skips /init)
    clientName: c.clientName || "posrouter-web-bridge",
    defaultTerminalId: c.defaultTerminalId || "TID001",
    defaultMerchantId: c.defaultMerchantId || "",
    // Timings (ms); undefined = the default in lensing.mjs.
    confirmMs: c.confirmMs, // broker confirmation of a send (5 s)
    redialMinMs: c.redialMinMs, // reconnect backoff (250 ms …
    redialMaxMs: c.redialMaxMs, // … 10 s)
    reconcileMs: c.reconcileMs, // wait for terminal answers after an outage (5 s)
    chaseMs: c.chaseMs, // first pause before asking again, then doubling to 5 min (5 s)
    watchMs: c.watchMs, // how long to wait for a payment's result (24 h)
    lateMs: c.lateMs, // keep listening after a negative result (1 h)
    retainMs: c.retainMs, // keep finished payments in memory (24 h)
  };
}

/** Build a config object from process.env (call from your host app). */
export function configFromEnv(env = process.env) {
  return normalizeConfig({
    participantCode: env.PARTICIPANT_CODE,
    participantKey: env.PARTICIPANT_KEY,
    gatewayBaseUrl: env.GATEWAY_BASE_URL,
    acquirerCode: env.ACQUIRER_CODE,
    targetPackageName: env.TARGET_PACKAGE_NAME,
    targetScheme: env.TARGET_SCHEME,
    currency: env.CURRENCY,
    natsUrlOverride: env.NATS_URL_OVERRIDE,
    natsToken: env.NATS_TOKEN,
    clientName: env.CLIENT_NAME,
    defaultTerminalId: env.DEFAULT_TERMINAL_ID,
    defaultMerchantId: env.DEFAULT_MERCHANT_ID,
  });
}

// ── helpers ───────────────────────────────────────────────────────────────
const SID_RE = /^[A-Za-z0-9_-]{8,100}$/;

// Session-id resolution. The SDK browser client mints its OWN id and sends it
// explicitly (query `?sid=` on the SSE stream, header `X-PR-Session-Id` on POSTs)
// — this is what makes the stream and the verbs land in the SAME session without
// racing a Set-Cookie on first paint. A cookie is the fallback for callers that
// don't send one (e.g. curl, a non-SDK page).
function defaultResolveSessionId(cookieName) {
  return (req, res) => {
    const explicit = explicitSid(req);
    if (explicit) return explicit;

    let sid = cookieValue(req, cookieName);
    if (!sid) {
      sid = crypto.randomUUID();
      // Behind multi-hop proxies x-forwarded-proto can be a comma list.
      const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
      const https = req.secure || proto === "https";
      // Minimal Set-Cookie without pulling in cookie-parser.
      const parts = [`${cookieName}=${sid}`, "HttpOnly", "SameSite=Lax", "Path=/", `Max-Age=${24 * 60 * 60}`];
      if (https) parts.push("Secure");
      res.append("Set-Cookie", parts.join("; "));
    }
    return sid;
  };
}

function explicitSid(req) {
  const fromQuery = typeof req.query?.sid === "string" ? req.query.sid : "";
  const h = req.headers["x-pr-session-id"];
  const fromHeader = typeof h === "string" ? h : Array.isArray(h) ? h[0] : "";
  const cand = (fromQuery || fromHeader || "").trim();
  return SID_RE.test(cand) ? cand : "";
}

function cookieValue(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() !== name) continue;
    const val = part.slice(idx + 1).trim();
    try {
      return decodeURIComponent(val);
    } catch {
      // A corrupt percent-sequence (set by another app on the domain) must not
      // 500 every request — treat it as "no cookie" so a fresh sid is minted.
      return "";
    }
  }
  return "";
}

function nonBlank(v) {
  return typeof v === "string" ? v.trim() !== "" : v != null && String(v).trim() !== "";
}

// Validate a money-moving verb BEFORE it hits a real terminal lane. The wire
// core will happily publish amount:null / attemptId:"undefined#1" otherwise.
function validateTxn(txn, { requireAmount }) {
  if (!nonBlank(txn.orderId)) return "orderId is required";
  if (requireAmount) {
    if (!Number.isSafeInteger(txn.amount) || txn.amount <= 0) {
      return "amount must be a positive integer in minor units (cents)";
    }
  }
  return null;
}

function normalizeTxn(body = {}) {
  return {
    terminalId: body.terminalId,
    merchantId: body.merchantId,
    orderId: typeof body.orderId === "string" ? body.orderId.trim() : body.orderId,
    // Keep the raw numeric value (do NOT round) so validateTxn can reject a
    // fractional amount — silently rounding 12.5 → 13 would mask a units bug.
    amount: body.amount != null ? Number(body.amount) : undefined,
    method: body.method || undefined,
    remark: body.remark || undefined,
    subMerchantId: body.subMerchantId || undefined,
    attemptId: body.attemptId || undefined,
    metadata: body.metadata || undefined,
  };
}

function emitAudit(onAudit, req, action, sent) {
  if (!onAudit) return;
  const p = sent.payload || {};
  try {
    // Pass the full sid (let the sink truncate) AND req, so a host that
    // authenticates users can attribute the action to a person.
    onAudit(
      {
        t: new Date().toISOString(),
        sid: String(req.sid || ""),
        action,
        terminalId: p.terminalId,
        merchantId: p.merchantId,
        orderId: p.orderId,
        attemptId: sent.attemptId,
        amount: p.amount,
        subject: sent.subject,
      },
      req
    );
  } catch {
    /* an audit sink throwing must never break a payment */
  }
}

// Safe to show: our own wording, no upstream detail.
const CLIENT_ERRORS = {
  VALIDATION: 400,
  LANE_FORBIDDEN: 403,
  NOT_CONNECTED: 409,
  LANE_MISMATCH: 409,
  DUPLICATE_ATTEMPT: 409,
  NOT_RECORDED: 503,
  SEND_UNCONFIRMED: 504,
};

function sendErr(res, e) {
  const code = e instanceof LensingError ? e.code : "ERROR";
  const status = CLIENT_ERRORS[code];
  if (status) {
    return res.status(status).json({ error: e.message, code, ...(e.payment ? { payment: e.payment } : {}) });
  }
  // GATEWAY_ERROR / NATS / unexpected: the raw message can carry upstream error
  // bodies and internal NATS topology (nats://host:4222). Log server-side, send
  // the browser only a code + generic text.
  console.error(`[posrouter] ${code}: ${e?.message || e}`);
  res.status(code === "GATEWAY_ERROR" ? 502 : 500).json({ error: "bridge could not complete the request", code });
}
