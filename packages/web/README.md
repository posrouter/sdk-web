# @posrouter/web

Browser A-side client for the [POSRouter web SDK](../../README.md). Framework-agnostic,
dependency-free ESM. Talks **only to your own origin** — the [`@posrouter/node-bridge`](../node-bridge)
router you mounted — never to NATS or the Gateway directly, and never holds the participant key.

The method surface mirrors the Android / iOS SDKs' A-side: `connect` / `pay` / `void` / `refund`
plus a result/state event stream.

## Install

```bash
npm install @posrouter/web
```

Or, no build step, via an import map (see [`examples/minimal`](../../examples/minimal)).

## Usage

```js
import { POSRouterClient } from "@posrouter/web";

const pr = new POSRouterClient({ baseUrl: "/api" });

pr.on("state",  (s) => {/* idle | connected | reconnecting | failed */});
pr.on("result", (r) => console.log("payment", r.status, r));

await pr.connect({ terminalId: "TID001", merchantId: "M-1" });
await pr.pay({ orderId: "ORDER-9", amount: 1250 });   // amount = minor units (cents)
await pr.void({ orderId: "ORDER-9" });
await pr.refund({ orderId: "ORDER-9", amount: 500 });
await pr.disconnect();
```

### Constructor

```js
new POSRouterClient({
  baseUrl: "/api",      // where the bridge router is mounted (default "/api")
  autoStream: true,     // open the SSE result stream immediately (default true)
  fetch,                // override fetch (tests / SSR)
  EventSource,          // override EventSource (tests / SSR / old webviews)
  sessionId,            // supply the session id instead of minting one (advanced)
});
```

In SSR / Node without `EventSource`, construction won't crash — the stream just
isn't opened; call `openStream()` in the browser (or inject `EventSource`). Calling
`openStream()` with no `EventSource` throws `POSRouterClientError("NO_EVENTSOURCE")`.

### Events

`on(event, fn)` returns an unsubscribe function.

| Event | Payload |
|---|---|
| `state` | `"idle" \| "connected" \| "reconnecting" \| "failed"` |
| `result` | parsed `PaymentResult` from the terminal |
| `raw` | `{ subject, data }` — raw wire result |
| `natserror` | `{ detail }` — async NATS/permission error |
| `open` / `error` | SSE stream lifecycle |

### Methods

`config()` · `connect(req)` · `pay(req)` · `void(req)` · `refund(req)` · `queryStatus(req)` ·
`cancelPendingPayment(orderId, attemptId?)` · `disconnect()` · `openStream()` / `closeStream()` ·
`destroy()`.

`queryStatus(req)` reconciles a lost pay/refund (resolves with `{ queryId, orderId, answers }`, not
via the `result` event). `cancelPendingPayment` stops surfacing an order's result locally — it does
not notify the terminal.

Errors reject with `POSRouterClientError` carrying a `code` (e.g. `NOT_CONNECTED`, `LANE_MISMATCH`).

## Notes

- Results only arrive on the **connected lane** (terminal + merchant). The client sends the active
  lane on every verb so the bridge can reject a mismatch.
- The client mints its own `sessionId` and sends it explicitly (query on the stream, header on
  POSTs), so the stream and the verbs always share one bridge session — no first-paint race. Serve
  the client and the bridge on the **same origin** (the bridge emits no CORS headers by default).
- A real NATS outage surfaces as state `"failed"`; routine SSE reconnects fire an `error` event but
  leave state intact. **Results emitted during a reconnect gap are not replayed** (no `Last-Event-ID`
  buffer yet) — confirm final outcomes out-of-band for anything that must not be missed.
- TypeScript types ship in [`types/index.d.ts`](types/index.d.ts).
