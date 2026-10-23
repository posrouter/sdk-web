# POSRouter Web SDK — Integration Guide

This guide is for developers integrating the **POSRouter Web SDK** into a website to take
card payments through a POSRouter terminal.

Your web app is the **initiator (A-side)**: it starts a payment and shows the result. A
separate POSRouter **terminal** performs the actual card transaction. Your page never
touches card data.

> **Web is remote-only.** Payments always go to a *remote* terminal over the network.

---

## 1. Why there are two packages

A browser can't safely do two things a native app can: hold your secret key, and open a
raw payment-network (NATS) connection. So the SDK is split across the trust boundary:

```
┌───────────────────┐  HTTPS (same origin) ┌────────────────────┐  network  ┌──────────┐
│  @posrouter/web    │ ───────────────────► │ @posrouter/        │ ────────► │ terminal │
│  (browser, NO keys)│ ◄─────────────────── │   node-bridge      │ ◄──────── │          │
└───────────────────┘                       │ (your server, key) │           └──────────┘
                                             └────────────────────┘
```

| Package | Runs on | Holds the key? |
|---|---|---|
| `@posrouter/node-bridge` | **your backend** | Yes — server-side only |
| `@posrouter/web` | the browser | No |

You deploy **both**, on the **same origin** (the browser talks only to your own server).

---

## 2. What you receive from us

| Value | Example | Notes |
|---|---|---|
| `participantCode` | `GPOS` | Your caller identity. |
| `participantKey` | *(secret)* | HMAC secret. **Server-side only — never send it to the browser.** |
| `acquirerCode` | `SUPY` | Acquirer rail. |
| `terminalId` / `merchantId` | `TID001` / `M-1001` | The lane you transact against. |
| `currency` | `NZD` | ISO-4217. |
| `gatewayBaseUrl` | `https://gateway.posrouter.com` | Usually the default. |

---

## 3. Backend — mount the bridge

Requires **Node ≥ 20** and **Express** (a peer dependency).

```bash
npm install @posrouter/node-bridge express
```

```js
import express from "express";
import { createBridgeRouter, configFromEnv } from "@posrouter/node-bridge";

const app = express();

// IMPORTANT: put YOUR authentication in front of the bridge. It holds the key and can
// drive real terminals — never expose it unauthenticated.
app.use(yourAuthMiddleware);

app.use("/api", createBridgeRouter({
  config: configFromEnv(),                     // reads the env vars below
  onAudit: (entry, req) => log(entry, req.user) // optional: audit each pay/void/refund
}));

app.listen(8787);
```

Serve your web page from the **same origin** as this bridge.

### Environment variables

```bash
PARTICIPANT_CODE=GPOS
PARTICIPANT_KEY=your-secret-key      # server-side only
ACQUIRER_CODE=SUPY
GATEWAY_BASE_URL=https://gateway.posrouter.com
CURRENCY=NZD
DEFAULT_TERMINAL_ID=TID001
DEFAULT_MERCHANT_ID=M-1001
```

Call `router.dispose()` on shutdown if you create bridges dynamically (tests, HMR).

---

## 4. Browser — the client

```bash
npm install @posrouter/web
```

```js
import { POSRouterClient } from "@posrouter/web";

const pr = new POSRouterClient({ baseUrl: "/api" });   // where you mounted the bridge

// Live status + results (open automatically):
pr.on("state",  (s) => {/* idle | connected | reconnecting | failed */});
pr.on("result", (r) => console.log("payment", r.status, r));

// 1) Connect a lane (terminal + merchant). Results arrive only on the connected lane.
await pr.connect({ terminalId: "TID001", merchantId: "M-1001" });

// 2) Take a payment. amount = integer minor units (cents): $12.50 → 1250.
await pr.pay({ orderId: "ORDER-9", amount: 1250, remark: "Table 4" });
```

`pay()` (and `void`/`refund`) resolve when the request is **accepted by the bridge** — the
actual **payment outcome arrives asynchronously on the `result` event**, so drive your UI
from `pr.on("result", …)`, not from the `pay()` return value.

### Payment method

`pay()` takes an optional `method`. **Omit it (or pass `"selection"`) to let the remote
terminal show its own method picker**; pass a concrete value to go straight to that method:

```js
await pr.pay({ orderId: "ORDER-9", amount: 1250, method: "selection" });   // terminal picks
```

| `method` | Terminal behaviour |
|---|---|
| *(omitted)* / `"selection"` | Terminal renders its method picker (card / EFTPOS / QR …). |
| `"emv_card"` | Contact / contactless bank card. |
| `"skyzer"` | EFTPOS / UnionPay via the Skyzer terminal app. |
| `"show_qr_code"` | Customer-presented QR (WeChat Pay / Alipay). |

Web is remote-only, so method selection always renders on the remote terminal. You can also
pass `metadata` (an object carried end-to-end and echoed back on the result); `subMerchantId`
belongs on `connect()`.

### Void and refund

```js
await pr.void({ orderId: "ORDER-9" });                    // soft-void an in-flight payment
await pr.refund({ orderId: "ORDER-9", amount: 500 });     // $5.00 refund
await pr.disconnect();                                     // drop the lane
```

### Query the final status of a transaction

Lost track of a pay or refund (tab closed, network drop, result never arrived)? Reconcile it. The
answers come back **in the promise** (not via the `result` event). Every terminal that recorded a
final outcome answers; terminals that don't know the order stay silent, so an empty `answers` means
"unknown", not "failed".

```js
const { answers } = await pr.queryStatus({
  orderId: "ORDER-9",
  terminalId: null,        // null/omit = ask every terminal of the merchant; or "TID001"
  operation: null,         // "pay" | "refund" | null = both
  timeoutMs: 5000,
});
// answers: array of final results, each { status, orderId, attemptId, amount, metadata, ... }
// metadata.operation = "refund" on refund answers; metadata.queryId / metadata.finalizedAt added.
```

Wire-compatible with the Android/iOS/terminal SDKs (`lensing.{ACQ}.{MID}.{SUB|_}.{TID}.query`, or
`…._._ALL.query` merchant-wide) — the bridge does the NATS request/reply on your server.

### Abandon a pending payment locally

```js
pr.cancelPendingPayment("ORDER-9");             // stop surfacing this order's result event locally
pr.cancelPendingPayment("ORDER-9", "ORDER-9#1"); // scope to one attempt
```

**Local only** — this just stops the browser from emitting that order's `result` event; it does
**not** notify the terminal, so a charge already in progress can still complete. Reconcile with
`queryStatus` if you abandoned locally and still need the real outcome. (Mirrors the native SDKs'
`cancelPendingPayment`, adapted to the web's event model.)

### Events

| Event | Payload |
|---|---|
| `state` | `"idle" \| "connected" \| "reconnecting" \| "failed"` |
| `result` | the payment outcome — `{ status, orderId, amount, ... }` |
| `natserror` | async network/permission error |
| `error` | stream-level error (also fires on routine reconnects) |

`status` on a result is `approved` / `declined` / `cancelled` / `error`.

### Stream lifecycle

The SSE result stream opens automatically on `new POSRouterClient()` (unless you pass
`autoStream: false`). You can also manage it explicitly:

```js
pr.openStream();    // open the SSE result stream (no-op if already open; call after autoStream:false,
                    // or in SSR once back in the browser / after passing opts.EventSource)
pr.closeStream();   // close the stream but keep the client usable (reopen with openStream())
pr.destroy();       // tear the client down entirely: closes the stream, drops listeners, resets state
```

Call `destroy()` when the component/page using the client unmounts so the SSE connection
isn't leaked.

### Handling the result

A pay stays **pending** until the customer acts on the terminal — approves, cancels, or it
times out. **No `result` arrives until then**, and if the customer walks away none may arrive
at all. So:

- Drive your UI from `pr.on("result", …)`, correlated by `orderId` (every result carries the
  `orderId` + `attemptId` you sent — see the example below).
- Show a "waiting on terminal" state between `pay()` resolving and the `result` event.
- **Set your own timeout** for a pay that never resolves, and reconcile final status
  server-side (the live stream is not a system of record — see §7).

```js
let currentOrderId = "ORDER-9";

pr.on("result", (r) => {
  if (r.orderId !== currentOrderId) return;             // correlate to your order
  switch (r.status) {
    case "approved":  /* success — r.transactionId, r.amount */ break;
    case "declined":  break;
    case "cancelled":
      // Distinguish who cancelled via r.metadata.cancelReason:
      //   "user_cancel"     → customer cancelled on the terminal
      //   "initiator_void"  → you called void() (see below)
      break;
    case "error":     break;
  }
});
```

Example `cancelled` result (customer cancelled on the terminal):

```json
{ "status": "cancelled", "orderId": "ORDER-9", "attemptId": "ORDER-9#1",
  "amount": 1250, "currency": "NZD", "message": "Cancelled on terminal",
  "metadata": { "cancelReason": "user_cancel" } }
```

A successful `void()` surfaces here too — as a `cancelled` result with
`metadata.cancelReason === "initiator_void"`.

Beyond `cancelReason`, a result's `metadata` may also carry — when the acquirer reports them
— `surcharge` and `tip` (minor units, as strings) and card details `cardScheme`, `cardLast4`,
`cardEntryMode`, `authCode`. All optional; a key is present only when the terminal returns it.

---

## 5. Error handling

Rejections are `POSRouterClientError` with a `.code`:

| Code | Meaning / action |
|---|---|
| `VALIDATION` | Blank `orderId` or non-positive `amount`. Fix the request. |
| `NOT_CONNECTED` | Call `connect()` before pay/void/refund. |
| `LANE_MISMATCH` | The verb's terminal/merchant doesn't match the connected lane. |
| `NOT_CONFIGURED` | The bridge has no key configured (server setup). |
| `NO_SESSION` | Session id could not be resolved (server misconfiguration). |
| `GATEWAY_ERROR` | Bridge ↔ Gateway handshake failed (wrong/whitespace key). |
| `BAD_RESPONSE` | Got a non-JSON response — usually a proxy/login wall in front of `/api`. |
| `NO_EVENTSOURCE` | No `EventSource` in this environment (SSR); open the stream in the browser. |

```js
try {
  await pr.pay({ orderId: "ORDER-9", amount: 1250 });
} catch (e) {
  console.error(e.code, e.message);   // e.g. "VALIDATION"
}
```

---

## 6. Deployment notes

- **Same origin.** Serve the page and the bridge on the same origin. The bridge emits no
  CORS headers by default; for a cross-origin split you must add CORS (allow-origin +
  credentials) on your bridge.
- **Auth is yours.** The bridge holds the key and drives real terminals — always mount an
  auth gate in front of `createBridgeRouter`.
- **The key stays on the server.** `@posrouter/web` never sees it; `/api/config` returns
  only UI defaults and a `keyConfigured` boolean.

## 7. Good to know

- **Amounts are always integer cents** (`$12.50` → `1250`).
- **`orderId` must be unique per payment and non-blank.**
- **Confirm outcomes server-side too.** The result is delivered over a live stream (SSE);
  a result emitted during a brief reconnect gap is **not replayed**, so for anything that
  must not be missed, also confirm the final status via your own backend / an order-status
  check.
- **Remote-only.** There is no same-device / local-acquirer path in the browser.

## 8. Runnable example

A complete minimal host + one-page UI is in [`examples/minimal`](../examples/minimal) —
copy it as a starting point.

## 9. Support

Contact your POSRouter integration contact for credentials, the `acquirerCode`, and your
terminal/merchant ids.
