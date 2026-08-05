# @posrouter/node-bridge

Server half of the [POSRouter web SDK](../../README.md). Holds the participant key, speaks the
**Lensing A-side wire** (V1.6) to NATS, and exposes it to the browser over REST + SSE as a
mountable Express router. Pair with [`@posrouter/web`](../web) in the browser.

The wire core (`src/lensing.mjs`) is extracted verbatim from `demo-website/server/lensing.mjs`
and is byte-compatible with the Android/iOS SDKs and the kiosk B-side — do not reshape subjects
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
| `resolveSessionId` | `(req, res) => string` | `pr_sid` cookie | How each browser session is identified (its own lane + results). |
| `onAudit` | `(entry) => void` | — | Called after each pay/void/refund with `{ t, sid, action, terminalId, merchantId, orderId, attemptId, amount, subject }`. |
| `sidCookie` | string | `"pr_sid"` | Session-id cookie name (default resolver only). |
| `reapIdleMs` | number | `900000` | Reap TTL for tab-closed idle sessions. |
| `prewarm` | boolean | `true` | Warm the shared NATS connection at mount. |

Returns an `express.Router` with `.lensingHub` attached for advanced use.

### Endpoints (relative to the mount path)

| Method | Path | |
|---|---|---|
| `GET`  | `/config` | UI defaults + `keyConfigured` + `natsState`. Never the key. |
| `GET`  | `/events` | SSE: `state` \| `result` \| `raw` \| `natserror`. |
| `POST` | `/connect` | `{ terminalId, merchantId, subMerchantId? }` — subscribe a lane. |
| `POST` | `/pay` | `{ orderId, amount, currency?, remark?, method?, attemptId?, metadata? }`. |
| `POST` | `/void` | `{ orderId, attemptId? }`. |
| `POST` | `/refund` | `{ orderId, amount, currency?, attemptId? }`. |
| `POST` | `/disconnect` | Drop the lane. |

Amounts are integer **minor units** (cents).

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
| `natsUrlOverride` | `NATS_URL_OVERRIDE` | — |
| `natsToken` | `NATS_TOKEN` | — (skip `/init` if set) |
| `defaultTerminalId` | `DEFAULT_TERMINAL_ID` | `TID001` |
| `defaultMerchantId` | `DEFAULT_MERCHANT_ID` | — |

## Also exported

The raw wire core, for building your own transport (Workers, WebSocket, etc.):
`LensingHub`, `Session`, `LensingError`, `subjects`, `computeSignature`, `fetchNatsCredentials`,
`buildPayPayload`, `buildVoidPayload`, `buildRefundPayload`, `defaultAttemptId`.

## Not here yet

- Level-3 asymmetric identity (this is Level-2 symmetric HMAC only).
- Publish to a registry (GitHub Packages config is staged in `package.json`).
- Concurrency beyond one shared participant connection is handled (per-session lanes), but
  a single bridge process shares one NATS identity — shard by process for hard tenant isolation.
