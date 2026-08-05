// Minimal host for the POSRouter web SDK: mount the bridge router, serve a page.
// This is the ~15 lines a merchant writes on their own backend. Auth is stubbed
// (see the TODO) — a real deployment MUST gate this: it drives live terminals.
//
//   cp ../../packages/node-bridge/.env.example .env   # fill in PARTICIPANT_KEY
//   node --env-file=.env server.mjs                    # http://localhost:8787

import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createBridgeRouter, configFromEnv } from "@posrouter/node-bridge";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);

const app = express();

// TODO(host): mount YOUR auth gate here, before the bridge. The bridge holds the
// participant key and can drive real terminals — never expose it unauthenticated.
// app.use(myAuthGate);

app.use(
  "/api",
  createBridgeRouter({
    config: configFromEnv(),
    onAudit: (e) => console.log("AUDIT", JSON.stringify(e)),
  })
);

// Serve the browser client so the no-build page can `import "@posrouter/web"`
// via an import map. A real app bundles it instead.
app.use("/vendor/posrouter-web", express.static(path.join(__dirname, "../../packages/web/src")));

app.use(express.static(path.join(__dirname, "public")));

app.listen(PORT, () => {
  console.log(`POSRouter web SDK example → http://localhost:${PORT}`);
  if (!process.env.PARTICIPANT_KEY) {
    console.log("  ⚠ PARTICIPANT_KEY not set — copy ../../packages/node-bridge/.env.example to .env.");
  }
});
