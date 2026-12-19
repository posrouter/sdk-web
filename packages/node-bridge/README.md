# @posrouter/node-bridge

Server half of the [POSRouter web SDK](../../README.md). Holds the participant key, speaks the
**Lensing A-side wire** (V1.6) to NATS, and exposes it to the browser over REST + SSE as a
mountable Express router. Pair with [`@posrouter/web`](../web) in the browser.

The wire format in `src/lensing.mjs` is byte-compatible with the Android/iOS SDKs and the kiosk B-side — do not reshape subjects
or payloads without changing all of them in lockstep.

## Install

```bash
npm install @posrouter/node-bridge express
```

`express` is a peer dependency. Requires Node ≥ 20 (native `fetch`, `crypto.randomUUID`).

## Usage

```js
import express from "express";
import { createBridgeRouter, configFromEnv } from "@posrouter/node-bridge";

const app = express();

// Auth is YOURS. The bridge holds the key and can drive real terminals —
// never mount it on a public origin without a gate in front.
app.use(myAuthGate);

app.use("/api", createBridgeRouter({
  config: configFromEnv(),          // or pass a plain config object
  onAudit: (e) => console.log("AUDIT", e),   // optional: every pay/void/refund
}));

app.listen(8787);
```

### `createBridgeRouter(options)`

| Option | Type | Default | |
|---|---|---|---|
| `config` | object | — | Bridge config (below). Build with `configFromEnv()` or by hand. |
| `resolveSessionId` | `(req, res) => string` | explicit sid → `pr_sid` cookie | How each browser session is identified (its own lane + results). Must return a non-empty string; a blank value is rejected with `400 NO_SESSION` rather than merging browsers into one session. |
| `resolveLane` | `(req) => lane \| null` (may be async) | — | Decide on the server which terminal a request may drive, as `{ terminalId, merchantId, subMerchantId? }`. The page then cannot choose one. `null` refuses. Asked on every verb. |
| `onBeforeSend` | `(payment) => any` | — | Awaited before a pay/refund leaves. Store the payment here; if it throws, nothing is sent. |
| `onTxn` | `(type, payment, result?) => any` | — | `sent` \| `not_sent` \| `unconfirmed` \| `claimed` \| `result`. Called whether or not a page is open. Save results here. |
| `onAudit` | `(entry, req) => void` | — | Called after each pay/void/refund with `{ t, sid, action, terminalId, merchantId, orderId, attemptId, amount, subject }` **and** the Express `req` (so a host can attribute the action to its authenticated user). |
| `sidCookie` | string | `"pr_sid"` | Session-id cookie name (fallback resolver only). |
| `reapIdleMs` | number | `900000` | Reap TTL for tab-closed idle sessions. |
| `prewarm` | boolean | `true` | Warm the shared NATS connection at mount. |

Returns an `express.Router` with `.lensingHub` attached for advanced use and an
async `.dispose()` — call it on shutdown / in-process reload (tests, HMR) to clear
the reaper and drain the NATS connection; without it each `createBridgeRouter()`
leaks a connection.

### Sessions

`@posrouter/web` mints its own id and sends it explicitly — `?sid=` on the SSE
stream, `X-PR-Session-Id` header on POSTs — so the stream and the verbs share one
session with no first-paint cookie race. Non-SDK callers fall back to the `pr_sid`
cookie. Ids must match `[A-Za-z0-9_-]{8,100}`.

### What happens to a payment

- **Offline:** pay/void/refund fail at once with `NOT_CONNECTED`. Nothing is queued or sent later.
- **Sent** means the NATS server confirmed it. If it did not, the code is `SEND_UNCONFIRMED`: the terminal
  may have the payment, so do not charge again before checking.
- **Same `orderId` + `attemptId` twice:** the second is refused with `DUPLICATE_ATTEMPT`. To charge the
  same order again on purpose, pass a new `attemptId`.
- **The bridge waits for the result**, page or no page, for up to 24 hours. After an outage it asks the
  terminal for results it missed, again and again until it answers.
- **Cancel can lose the race:** a payment may go `cancelled` → `approved`. `approved` never changes back.
- **After a restart** the bridge's memory is empty. Pass each stored payment without a result to
  `router.lensingHub.resume({ terminalId, merchantId, orderId, attemptId, amount, currency })`. This also
  means duplicates from before the restart must be caught in your `onBeforeSend`.

### Endpoints (relative to the mount path)

| Method | Path | |
|---|---|---|
| `GET`  | `/config` | UI defaults + `keyConfigured` + `natsState`. Never the key. |
| `GET`  | `/events` | SSE: `state` \| `claimed` \| `result` \| `raw` \| `natserror`. Missed events are replayed on reconnect (`Last-Event-ID`). |
| `POST` | `/connect` | `{ terminalId, merchantId, subMerchantId? }` — subscribe a lane. |
| `POST` | `/pay` | `{ orderId, amount, currency?, remark?, method?, attemptId?, metadata? }`. |
| `POST` | `/void` | `{ orderId, attemptId? }`. |
| `POST` | `/refund` | `{ orderId, amount, currency?, attemptId? }`. |
| `POST` | `/payment` | `{ orderId, attemptId?, kind? }` — what the bridge knows about a payment. `null` = no record, not "not charged". |
| `POST` | `/query` | `{ orderId, terminalId?, attemptId?, operation?, timeoutMs? }` — ask the terminals. Empty `answers` = unknown. |
| `POST` | `/disconnect` | Drop the lane. |

Amounts are integer **minor units** (cents). `/pay` and `/refund` reject a missing/blank
`orderId` or a non-positive / non-integer `amount` with `400 VALIDATION` **before** anything
reaches the terminal — the wire core would otherwise publish `amount:null` / `attemptId:"undefined#1"`.

## Config

Build from env with `configFromEnv()` (see [`.env.example`](.env.example)) or pass a plain object
to `normalizeConfig` shape:

| Key | Env | Default |
|---|---|---|
| `participantCode` | `PARTICIPANT_CODE` | `GPOS` |
| `participantKey` | `PARTICIPANT_KEY` | — (**required** unless `natsToken`) |
| `gatewayBaseUrl` | `GATEWAY_BASE_URL` | `https://gateway.posrouter.com` |
| `acquirerCode` | `ACQUIRER_CODE` | `SUPY` |
| `targetPackageName` | `TARGET_PACKAGE_NAME` | `ezypay.com.globe.cardpos` |
| `targetScheme` | `TARGET_SCHEME` | `ezypos://` |
| `currency` | `CURRENCY` | `NZD` |
| `natsUrlOverride` | `NATS_URL_OVERRIDE` | — (`nats://`, `ws://` or `wss://`) |
| `natsToken` | `NATS_TOKEN` | — ⚠️ internal/testing only: skips `/init` by supplying a pre-minted NATS token. This token embeds the shared salt — **never distribute it to a partner.** Partners use `participantKey` (the `/init` handshake) so the salt/token stay server-side. |
| `defaultTerminalId` | `DEFAULT_TERMINAL_ID` | `TID001` |
| `defaultMerchantId` | `DEFAULT_MERCHANT_ID` | — |

## Also exported

The raw wire core, for building your own transport (Workers, WebSocket, etc.):
`LensingHub`, `Session`, `LensingError`, `subjects`, `computeSignature`, `fetchNatsCredentials`,
`buildPayPayload`, `buildVoidPayload`, `buildRefundPayload`, `defaultAttemptId`.

## Known limitations

- **One process.** Payments are tracked in memory. With several bridge processes, a browser must stay
  on one of them, and duplicates across processes must be caught in `onBeforeSend`.
- **Cross-origin.** The client sends `credentials`/explicit sid, but this router emits no
  CORS headers — mount it **same-origin** with the page. For a cross-origin split, add CORS
  (`Access-Control-Allow-Origin` + credentials) and, if you also want the cookie fallback,
  `SameSite=None; Secure`.
- **Level-3** asymmetric identity is not implemented (this is Level-2 symmetric HMAC only).
- **Registry publish** is staged in `package.json` (GitHub Packages) but not yet done.
- **Tenant isolation.** Per-session lanes are isolated, but a single bridge process shares
  one NATS identity — shard by process for hard multi-tenant isolation.
