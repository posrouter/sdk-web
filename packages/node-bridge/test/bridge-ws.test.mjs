// The same cases again over WebSocket (the test broker is wss:// only).
process.env.FAKE_NATS = "ws";
await import("./bridge.test.mjs");
