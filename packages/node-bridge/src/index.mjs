// @posrouter/node-bridge — public entry.
//
// The server half of the POSRouter web SDK: holds the participant key, speaks
// the Lensing A-side wire to NATS, and exposes it to the browser over REST + SSE.
// Pair it with @posrouter/web in the browser.

export { createBridgeRouter, normalizeConfig, configFromEnv } from "./router.mjs";
export {
  LensingHub,
  Session,
  LensingError,
  subjects,
  computeSignature,
  fetchNatsCredentials,
  buildPayPayload,
  buildVoidPayload,
  buildRefundPayload,
  defaultAttemptId,
} from "./lensing.mjs";
