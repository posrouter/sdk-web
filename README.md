# POSRouter Web SDK

Browser A-side (initiator) for the **Lensing Protocol V1.6** — the web counterpart of
[`sdk-android`](../sdk-android) and [`sdk-ios`](../sdk-ios). Send `pay` / `void` / `refund`
to a remote terminal ([`posrouter-kiosk`](../posrouter-kiosk) B-side) and receive the `result`.

> **Scope: A-side, remote-only.** The web has no Level-1 local track — a browser can't
> launch a co-located acquirer app the way an Android intent / iOS URL scheme can. Like the
> iOS SDK this is initiator-only; unlike it, the transport is **always** the remote Lensing
> wire (NATS). See [`../protocol-specs`](../protocol-specs).

## Why two packages

A web page can't do what the native SDKs do in-process, for two hard reasons:

1. **The participant key must never ship to the browser.** The Gateway `/init` HMAC
   handshake (and the NATS credential it returns) depends on the alliance secret.
2. **The NATS credential covers every merchant of the participant**, so a page must not connect to NATS itself.

So the SDK is split across the trust boundary:

```
┌─────────────────────┐   REST + SSE    ┌──────────────────────┐    NATS     ┌───────────┐
│  @posrouter/web      │ ──────────────► │ @posrouter/          │ ──────────► │ terminal  │
│  (browser, no keys)  │ ◄────────────── │   node-bridge        │ ◄────────── │ / kiosk   │
└─────────────────────┘   your origin    │  (holds the key)     │             └───────────┘
                                          └──────────────────────┘
```

| Package | Runs | Role |
|---|---|---|
| [`@posrouter/web`](packages/web) | browser | `connect`/`pay`/`void`/`refund` + result stream. Talks only to your origin. Zero secrets. |
| [`@posrouter/node-bridge`](packages/node-bridge) | your backend | Holds the key, does `/init` HMAC + NATS, exposes the A-side as a mountable Express router. |

The bridge is the productized form of [`demo-website/server`](../demo-website/server); its wire
core (`lensing.mjs`) is byte-compatible with the Android/iOS SDKs and the kiosk.

## Quick start

**Backend** — mount the router (auth is yours to add; it drives real terminals):

```js
import express from "express";
import { createBridgeRouter, configFromEnv } from "@posrouter/node-bridge";

const app = express();
app.use(myAuthGate);                                  // REQUIRED before the bridge
app.use("/api", createBridgeRouter({ config: configFromEnv() }));
app.listen(8787);
```

**Browser**:

```js
import { POSRouterClient } from "@posrouter/web";

const pr = new POSRouterClient({ baseUrl: "/api" });
pr.on("state",  (s) => {/* idle | connected | reconnecting | failed */});
pr.on("claimed", (c) => {/* the terminal has picked it up */});
pr.on("result", (r) => console.log(r.status, r));

await pr.connect({ terminalId: "TID001", merchantId: "M-1" });
await pr.pay({ orderId: "ORDER-9", amount: 1250 });   // amount = minor units (cents)
```

Runnable end-to-end (needs a `PARTICIPANT_KEY` + a live terminal on the lane):

```bash
cd examples/minimal
cp ../../packages/node-bridge/.env.example .env   # fill in PARTICIPANT_KEY
npm install                                        # from the repo root (workspaces)
node --env-file=.env server.mjs                    # http://localhost:8787
```

## Status

The bridge follows every payment to its result on the server, so a closed page or a dropped
connection does not lose it. `npm test` covers this against an in-process fake NATS server, over TCP
and WebSocket. Not yet published to a registry; Level-3 (asymmetric) not implemented. See [`COLLAB.md`](../COLLAB.md) for the
current handoff state and the roadmap.

## Layout

```
sdk-web/
├── packages/
│   ├── node-bridge/   @posrouter/node-bridge — server: lensing core + mountable router
│   └── web/           @posrouter/web        — browser client + .d.ts
└── examples/minimal/  one-file host + one-page A-side UI
```
