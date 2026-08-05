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
  const hub = new LensingHub(cfg);
  const reaper = setInterval(() => hub.reapIdle(opts.reapIdleMs || DEFAULT_REAP_MS), 60 * 1000);
  reaper.unref?.();

  const router = express.Router();
  router.lensingHub = hub;
  router.use(express.json());

  // Ensure every request carries a session id (req.sid) before any handler runs.
  router.use((req, res, next) => {
    req.sid = resolveSessionId(req, res);
    next();
  });

  // Config the browser is allowed to know — never the key. Just UI defaults +
  // whether the server is actually able to connect.
  router.get("/config", (_req, res) => {
    res.json({
      defaults: {
        terminalId: cfg.defaultTerminalId,
        merchantId: cfg.defaultMerchantId,
        currency: cfg.currency,
        acquirerCode: cfg.acquirerCode,
        participantCode: cfg.participantCode,
      },
      keyConfigured: Boolean(cfg.participantKey || cfg.natsToken),
      natsState: hub.natsState,
    });
  });

  // SSE stream: state | result | raw | natserror for this browser's session.
  router.get("/events", (req, res) => {
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.flushHeaders?.();
    const session = hub.session(req.sid);
    res.write(`event: state\ndata: ${JSON.stringify({ state: session.state })}\n\n`);
    const onState = (s) => res.write(`event: state\ndata: ${JSON.stringify({ state: s })}\n\n`);
    const onResult = (r) => res.write(`event: result\ndata: ${JSON.stringify(r)}\n\n`);
    const onRaw = (r) => res.write(`event: raw\ndata: ${JSON.stringify(r)}\n\n`);
    const onErr = (e) => res.write(`event: natserror\ndata: ${JSON.stringify(e)}\n\n`);
    session.on("state", onState);
    session.on("result", onResult);
    session.on("raw", onRaw);
    session.on("natserror", onErr);
    session.addSse(res);
    const ping = setInterval(() => res.write(": ping\n\n"), 25000);
    req.on("close", () => {
      clearInterval(ping);
      session.off("state", onState);
      session.off("result", onResult);
      session.off("raw", onRaw);
      session.off("natserror", onErr);
      session.removeSse(res);
    });
  });

  router.post("/connect", async (req, res) => {
    try {
      if (!cfg.participantKey && !cfg.natsToken) {
        return res.status(400).json({ error: "participantKey (or natsToken) not configured on the bridge" });
      }
      const { terminalId, merchantId, subMerchantId } = req.body || {};
      if (!terminalId || !merchantId) {
        return res.status(400).json({ error: "terminalId and merchantId are required" });
      }
      const info = await hub.session(req.sid).connect({ terminalId, merchantId, subMerchantId });
      res.json({ ok: true, ...info });
    } catch (e) {
      sendErr(res, e);
    }
  });

  router.post("/pay", (req, res) => {
    try {
      const sent = hub.session(req.sid).publishPay(normalizeTxn(req.body));
      emitAudit(onAudit, req, "pay", sent);
      res.json({ ok: true, ...sent });
    } catch (e) {
      sendErr(res, e);
    }
  });

  router.post("/void", (req, res) => {
    try {
      const sent = hub.session(req.sid).publishVoid(normalizeTxn(req.body));
      emitAudit(onAudit, req, "void", sent);
      res.json({ ok: true, ...sent });
    } catch (e) {
      sendErr(res, e);
    }
  });

  router.post("/refund", (req, res) => {
    try {
      const sent = hub.session(req.sid).publishRefund(normalizeTxn(req.body));
      emitAudit(onAudit, req, "refund", sent);
      res.json({ ok: true, ...sent });
    } catch (e) {
      sendErr(res, e);
    }
  });

  router.post("/disconnect", (req, res) => {
    hub.session(req.sid).close();
    res.json({ ok: true });
  });

  if (opts.prewarm !== false) {
    // Pre-warm the shared NATS connection so the first Connect is subscribe-only.
    hub.warm().catch(() => {
      /* deferred; connects lazily on first use */
    });
  }

  return router;
}

// ── config ──────────────────────────────────────────────────────────────────
export function normalizeConfig(c) {
  return {
    participantCode: (c.participantCode || "GPOS").trim(),
    participantKey: c.participantKey || "",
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

// ── helpers (from index.mjs) ─────────────────────────────────────────────────
function defaultResolveSessionId(cookieName) {
  return (req, res) => {
    let sid = cookieValue(req, cookieName);
    if (!sid) {
      sid = crypto.randomUUID();
      const https = req.secure || req.headers["x-forwarded-proto"] === "https";
      // Minimal Set-Cookie without pulling in cookie-parser.
      const parts = [
        `${cookieName}=${sid}`,
        "HttpOnly",
        "SameSite=Lax",
        "Path=/",
        `Max-Age=${24 * 60 * 60}`,
      ];
      if (https) parts.push("Secure");
      res.append("Set-Cookie", parts.join("; "));
    }
    return sid;
  };
}

function cookieValue(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return "";
}

function normalizeTxn(body = {}) {
  return {
    terminalId: body.terminalId,
    merchantId: body.merchantId,
    orderId: body.orderId,
    amount: body.amount != null ? Math.round(Number(body.amount)) : undefined,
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
    onAudit({
      t: new Date().toISOString(),
      sid: String(req.sid || "").slice(0, 8),
      action,
      terminalId: p.terminalId,
      merchantId: p.merchantId,
      orderId: p.orderId,
      attemptId: sent.attemptId,
      amount: p.amount,
      subject: sent.subject,
    });
  } catch {
    /* an audit sink throwing must never break a payment */
  }
}

function sendErr(res, e) {
  const code = e instanceof LensingError ? e.code : "ERROR";
  const status = code === "NOT_CONNECTED" || code === "LANE_MISMATCH" ? 409 : 500;
  res.status(status).json({ error: e.message, code });
}
