// node --test — every case runs against an in-process fake NATS server; no network, no terminal.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { LensingHub, createBridgeRouter, normalizeConfig } from "../src/index.mjs";
import { POSRouterClient } from "../../web/src/index.js";
import { FakeNats, until } from "./fake-nats.mjs";

const LANE = { terminalId: "T1", merchantId: "M1" };
const P = "lensing.SUPY.M1._.T1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanup = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()();
});

async function nats() {
  const s = await new FakeNats().start();
  cleanup.push(() => s.stop());
  return s;
}

function config(s, over) {
  return normalizeConfig({
    natsToken: "t", natsUrlOverride: s.url, participantCode: "WEB",
    confirmMs: 300, redialMinMs: 20, redialMaxMs: 60, reconcileMs: 150, ...over,
  });
}

async function setup({ hooks, cfg } = {}) {
  const s = await nats();
  const events = [];
  const hub = new LensingHub(config(s, cfg), { onTxn: (type, txn) => events.push([type, txn.orderId, txn.status]), ...hooks });
  cleanup.push(() => hub.close());
  const page = hub.session("page-one");
  await page.connect(LANE);
  await until(() => s.subscribed(`${P}.result`), "result subscription");
  return { s, hub, page, events };
}

const result = (orderId, status, extra = {}) => ({ terminalId: "T1", orderId, attemptId: `${orderId}#1`, status, amount: 100, currency: "NZD", ...extra });
const rejects = (p, code) => assert.rejects(p, (e) => (assert.equal(e.code, code), true));

// ── sending ─────────────────────────────────────────────────────────────────

test("link down: pay fails at once, never arrives later, and the same attempt may be retried", async () => {
  const { s, hub, page } = await setup();
  await s.stop();
  await until(() => hub.natsState === "reconnecting", "outage noticed");
  await rejects(page.publishPay({ orderId: "O1", amount: 100 }), "NOT_CONNECTED");
  await rejects(page.publishVoid({ orderId: "O1" }), "NOT_CONNECTED");
  await s.start();
  await until(() => page.state === "connected", "reconnect");
  await sleep(200);
  assert.deepEqual(s.payloads("pay"), []);
  assert.deepEqual(s.payloads("void"), []);
  await page.publishPay({ orderId: "O1", amount: 100 });
  assert.equal(s.payloads("pay").length, 1);
});

test("link that looks open but is dead: outcome is unknown, not 'sent', and cannot be sent twice", async () => {
  const { s, hub, page, events } = await setup();
  s.mute = true;
  await rejects(page.publishPay({ orderId: "O2", amount: 100 }), "SEND_UNCONFIRMED");
  assert.equal(page.payment({ orderId: "O2" }).status, "unconfirmed");
  s.mute = false;
  await until(() => hub.natsState === "connected" && s.subscribed(`${P}.result`), "reconnect");
  await rejects(page.publishPay({ orderId: "O2", amount: 100 }), "DUPLICATE_ATTEMPT");
  await sleep(100);
  assert.deepEqual(s.payloads("pay"), []);
  assert.ok(events.some(([t, o]) => t === "unconfirmed" && o === "O2"));
});

test("double click: one pay reaches the terminal, the second is told about the first", async () => {
  const { s, page } = await setup();
  const [a, b] = await Promise.allSettled([1, 2].map(() => page.publishPay({ orderId: "O3", amount: 100 })));
  assert.equal(a.status, "fulfilled");
  assert.equal(b.reason.code, "DUPLICATE_ATTEMPT");
  assert.equal(b.reason.payment.orderId, "O3");
  assert.equal(s.payloads("pay").length, 1);
  await page.publishPay({ orderId: "O3", amount: 100, attemptId: "O3#2" });
  assert.equal(s.payloads("pay").length, 2);
});

test("a payment that cannot be recorded is not sent", async () => {
  const { s, page } = await setup({ hooks: { onBeforeSend: async () => { throw new Error("database down"); } } });
  await rejects(page.publishPay({ orderId: "O4", amount: 100 }), "NOT_RECORDED");
  assert.deepEqual(s.payloads("pay"), []);
  assert.equal(page.payment({ orderId: "O4" }), null);
});

test("the wire payload is unchanged", async () => {
  const { s, page } = await setup();
  await page.publishPay({ orderId: "O5", amount: 1250, method: "emv_card" });
  assert.deepEqual(s.payloads("pay")[0], {
    terminalId: "T1", amount: 1250, currency: "NZD", targetPackageName: "ezypay.com.globe.cardpos", targetScheme: "ezypos://",
    orderId: "O5", attemptId: "O5#1", attemptCode: "SUPY", acquirerCode: "SUPY", merchantId: "M1", method: "emv_card", metadata: {},
  });
});

// ── results ─────────────────────────────────────────────────────────────────

test("page closed mid-payment: the bridge still gets the result, and a reopened page finds it", async () => {
  const { s, hub, page, events } = await setup();
  await page.publishPay({ orderId: "R1", amount: 100 });
  hub.dropSession("page-one");
  s.emit(`${P}.result`, result("R1", "approved"));
  await until(() => events.some((e) => e.join() === "result,R1,approved"), "result hook");
  const again = hub.session("page-two");
  await again.connect(LANE);
  assert.equal(again.payment({ orderId: "R1" }).status, "approved");
});

test("page reopened before the result: it arrives on the new page", async () => {
  const { s, hub, page } = await setup();
  await page.publishPay({ orderId: "R2", amount: 100 });
  hub.dropSession("page-one");
  const again = hub.session("page-two");
  await again.connect(LANE);
  assert.equal(again.payment({ orderId: "R2" }).status, "sent");
  const got = [];
  again.on("result", (r) => got.push(r.status));
  s.emit(`${P}.result`, result("R2", "approved"));
  await until(() => got.length, "result on the new page");
  assert.deepEqual(got, ["approved"]);
});

test("result published during an outage is fetched from the terminal afterwards", async () => {
  const { s, hub, page } = await setup();
  await page.publishPay({ orderId: "R3", amount: 100 });
  s.onPub = (m) => {
    if (!m.subject.endsWith(".query")) return;
    const q = JSON.parse(m.data);
    s.emit(m.reply, result(q.orderId, "approved", { metadata: { queryId: q.queryId } }));
  };
  await s.stop();
  await until(() => hub.natsState === "reconnecting", "outage");
  await s.start();
  await until(() => page.payment({ orderId: "R3" }).status === "approved", "recovered result");
});

test("terminal comes back later than the bridge: it is asked again until it answers", async () => {
  const { s, hub, page } = await setup({ cfg: { chaseMs: 30, reconcileMs: 40 } });
  await page.publishPay({ orderId: "R5", amount: 100 });
  let asked = 0;
  s.onPub = (m) => {
    if (!m.subject.endsWith(".query") || ++asked < 3) return; // offline for the first two questions
    const q = JSON.parse(m.data);
    s.emit(m.reply, result(q.orderId, "approved", { metadata: { queryId: q.queryId } }));
  };
  await s.stop();
  await until(() => hub.natsState === "reconnecting", "outage");
  await s.start();
  await until(() => page.payment({ orderId: "R5" }).status === "approved", "recovered result");
  await sleep(200);
  assert.equal(asked, 3); // and no more questions once it is settled
});

test("terminal has no answer after an outage: the payment stays open, never turned into a decline", async () => {
  const { s, hub, page } = await setup();
  await page.publishPay({ orderId: "R4", amount: 100 });
  await s.stop();
  await until(() => hub.natsState === "reconnecting", "outage");
  await s.start();
  await until(() => s.payloads("query").length, "query");
  await sleep(250);
  assert.equal(page.payment({ orderId: "R4" }).status, "sent");
});

test("claimed tells an online terminal from an offline one", async () => {
  const { s, page } = await setup();
  const got = [];
  page.on("claimed", (c) => got.push(c.orderId));
  await page.publishPay({ orderId: "R5", amount: 100 });
  assert.equal(page.payment({ orderId: "R5" }).claimedAt, null);
  s.emit(`${P}.claimed`, { terminalId: "T1", orderId: "R5", attemptId: "R5#1", claimedAt: 1 });
  await until(() => got.length, "claimed");
  assert.equal(page.payment({ orderId: "R5" }).status, "claimed");
});

test("cancel loses the race: cancelled then approved ends approved; a late cancel never hides an approval", async () => {
  const { s, page } = await setup();
  const got = [];
  page.on("result", (r) => got.push(r.status));
  await page.publishPay({ orderId: "R6", amount: 100 });
  await page.publishVoid({ orderId: "R6" });
  s.emit(`${P}.result`, result("R6", "cancelled"));
  s.emit(`${P}.result`, result("R6", "approved"));
  s.emit(`${P}.result`, result("R6", "cancelled"));
  await until(() => got.length >= 2, "two results");
  await sleep(50);
  assert.deepEqual(got, ["cancelled", "approved"]);
  assert.equal(page.payment({ orderId: "R6" }).status, "approved");
});

test("two pages on one terminal see only their own payment; another till's result is shown to nobody", async () => {
  const { s, hub, page } = await setup();
  const other = hub.session("page-two");
  await other.connect(LANE);
  const seen = { one: [], two: [] };
  page.on("event", (e) => e.event !== "state" && seen.one.push(e.data.orderId ?? "raw"));
  other.on("event", (e) => e.event !== "state" && seen.two.push(e.data.orderId ?? "raw"));
  await page.publishPay({ orderId: "A", amount: 100 });
  await other.publishPay({ orderId: "B", amount: 200 });
  s.emit(`${P}.result`, result("TILL-9", "approved"));
  s.emit(`${P}.result`, result("A", "approved"));
  s.emit(`${P}.result`, result("B", "approved"));
  await until(() => seen.two.includes("B"), "B");
  assert.deepEqual(seen, { one: ["raw", "A"], two: ["raw", "B"] });
});

test("after a restart a stored payment can be followed again", async () => {
  const { s, hub, events } = await setup();
  const t = await hub.resume({ ...LANE, orderId: "OLD", attemptId: "OLD#1", amount: 100 });
  assert.equal(t.status, "unconfirmed");
  s.emit(`${P}.result`, result("OLD", "declined"));
  await until(() => events.some((e) => e.join() === "result,OLD,declined"), "result");
});

// ── over HTTP, with the real browser client ─────────────────────────────────

async function host(s, opts) {
  const app = express();
  const router = createBridgeRouter({ config: config(s), ...opts });
  app.use("/api", router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(async () => {
    await router.dispose();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  return `http://127.0.0.1:${server.address().port}/api`;
}

const client = (baseUrl, opts) => new POSRouterClient({ baseUrl, autoStream: false, ...opts });

// Read an SSE stream until `count` non-state events arrived.
async function stream(baseUrl, sid, lastEventId, count) {
  const ac = new AbortController();
  const res = await fetch(`${baseUrl}/events?sid=${sid}`, { signal: ac.signal, headers: lastEventId ? { "Last-Event-ID": lastEventId } : {} });
  const out = [];
  let text = "";
  const reader = res.body.getReader();
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      text += Buffer.from(value).toString();
      let cut;
      while ((cut = text.indexOf("\n\n")) >= 0) {
        const f = Object.fromEntries(text.slice(0, cut).split("\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 2)]));
        text = text.slice(cut + 2);
        if (f.event) out.push({ id: f.id, event: f.event, data: JSON.parse(f.data) });
      }
    }
  })().catch(() => {});
  await until(() => out.some((e) => e.event === "state") && out.filter((e) => e.event !== "state").length >= count, `${count} events`);
  ac.abort();
  await pump;
  return out;
}

test("browser stream drops during the payment: the reconnect replays what it missed", async () => {
  const s = await nats();
  const base = await host(s);
  const c = client(base);
  await c.connect(LANE);
  const [first] = await stream(base, c.sessionId, null, 0);
  await c.pay({ orderId: "H1", amount: 100 });
  s.emit(`${P}.claimed`, { terminalId: "T1", orderId: "H1", attemptId: "H1#1" });
  s.emit(`${P}.result`, result("H1", "approved"));
  await until(async () => (await c.getPayment({ orderId: "H1" })).status === "approved", "approved");
  const missed = await stream(base, c.sessionId, first.id, 3);
  assert.deepEqual(missed.map((e) => e.event), ["claimed", "raw", "result", "state"]);
  assert.equal(missed[2].data.status, "approved");
  const nothing = await stream(base, c.sessionId, missed[2].id, 0);
  assert.deepEqual(nothing.map((e) => e.event), ["state"]);
});

test("terminal chosen by the server: the page cannot pick, read or keep another one", async () => {
  const s = await nats();
  const pairing = { "register-1": { terminalId: "T1", merchantId: "M1" }, "register-2": { terminalId: "T2", merchantId: "M1" } };
  const base = await host(s, { resolveLane: async (req) => pairing[req.headers["x-register"]] });
  const as = (reg) => client(base, { fetch: (u, o) => fetch(u, { ...o, headers: { ...o.headers, "x-register": reg } }) });

  const c = as("register-1");
  assert.equal((await c.config()).laneFromServer, true);
  await rejects(c.connect({ terminalId: "T2", merchantId: "M1" }), "LANE_MISMATCH");
  await c.connect();
  assert.equal(c.lane.terminalId, "T1");
  await c.pay({ orderId: "L1", amount: 100 });
  assert.equal(s.payloads("pay")[0].terminalId, "T1");

  const other = as("register-2");
  await other.connect();
  assert.equal(await other.getPayment({ orderId: "L1" }), null);
  await c.queryStatus({ orderId: "L1", terminalId: "T2", timeoutMs: 20 });
  assert.equal(s.payloads("query").at(-1).terminalId, "T1");

  await rejects(as("stranger").connect(), "LANE_FORBIDDEN");
  pairing["register-1"] = { terminalId: "T3", merchantId: "M1" };
  await rejects(c.pay({ orderId: "L2", amount: 100 }), "LANE_MISMATCH");
  delete pairing["register-1"];
  await rejects(c.void({ orderId: "L1" }), "LANE_FORBIDDEN");
  assert.equal(s.payloads("pay").length, 1);
  assert.equal(s.payloads("void").length, 0);
});

test("duplicate over HTTP carries the earlier payment; bad amounts never reach the terminal", async () => {
  const s = await nats();
  const c = client(await host(s));
  await c.connect(LANE);
  await c.pay({ orderId: "D1", amount: 100 });
  await assert.rejects(c.pay({ orderId: "D1", amount: 100 }), (e) => e.code === "DUPLICATE_ATTEMPT" && e.payment.status === "sent");
  for (const amount of [0, -1, 12.5, "abc", null]) await rejects(c.pay({ orderId: "D2", amount }), "VALIDATION");
  assert.equal(s.payloads("pay").length, 1);
});
