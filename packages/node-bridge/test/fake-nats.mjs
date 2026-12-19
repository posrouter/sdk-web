// A tiny in-process NATS server (core protocol only: CONNECT / PING / SUB / UNSUB / PUB), so the tests can
// cut and restore the link at will without a nats-server binary. It records every PUB it receives.
// With FAKE_NATS=ws it speaks the same protocol over WebSocket.
import net from "node:net";
import http from "node:http";
import { WebSocketServer, createWebSocketStream } from "ws";

const WS = process.env.FAKE_NATS === "ws";

export class FakeNats {
  constructor() {
    this.published = []; // { subject, data, at }
    this.clients = new Set();
    this.port = 0;
    this.server = null;
    this.mute = false; // true = accept bytes but never process/answer them (dead link that still looks open)
  }

  get url() {
    return `${WS ? "ws" : "nats"}://127.0.0.1:${this.port}`;
  }

  async start() {
    if (WS) {
      this.server = http.createServer();
      new WebSocketServer({ server: this.server }).on("connection", (ws) => this._client(createWebSocketStream(ws)));
    } else {
      this.server = net.createServer((sock) => this._client(sock));
    }
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, "127.0.0.1", resolve);
    });
    this.port = this.server.address().port;
    return this;
  }

  // Cut every connection and refuse new ones until start() is called again (same port).
  async stop() {
    const server = this.server;
    this.server = null;
    for (const c of this.clients) c.sock.destroy();
    this.clients.clear();
    if (server) await new Promise((r) => server.close(r));
  }

  payloads(verb) {
    return this.published.filter((p) => p.subject.endsWith(`.${verb}`)).map((p) => JSON.parse(p.data));
  }

  // Deliver a message as if a terminal had published it.
  emit(subject, obj, reply = "") {
    this._route(subject, reply, Buffer.from(typeof obj === "string" ? obj : JSON.stringify(obj)));
  }

  subscribed(subject) {
    return [...this.clients].some((c) => [...c.subs.values()].some((s) => matches(s, subject)));
  }

  _route(subject, reply, data) {
    for (const c of this.clients) {
      for (const [sid, pattern] of c.subs) {
        if (!matches(pattern, subject)) continue;
        c.sock.write(`MSG ${subject} ${sid} ${reply ? reply + " " : ""}${data.length}\r\n`);
        c.sock.write(Buffer.concat([data, Buffer.from("\r\n")]));
      }
    }
  }

  _client(sock) {
    const c = { sock, subs: new Map(), buf: Buffer.alloc(0) };
    this.clients.add(c);
    sock.on("error", () => {});
    sock.on("close", () => this.clients.delete(c));
    sock.write(`INFO ${JSON.stringify({ server_id: "fake", version: "2.10.0", proto: 1, max_payload: 1048576, headers: true })}\r\n`);
    sock.on("data", (d) => {
      if (this.mute) return;
      c.buf = Buffer.concat([c.buf, d]);
      this._drain(c);
    });
  }

  _drain(c) {
    for (;;) {
      const eol = c.buf.indexOf("\r\n");
      if (eol < 0) return;
      const line = c.buf.subarray(0, eol).toString();
      const [op, ...a] = line.split(/\s+/);
      if (op.toUpperCase() === "PUB") {
        const n = Number(a[a.length - 1]);
        if (c.buf.length < eol + 2 + n + 2) return;
        const data = c.buf.subarray(eol + 2, eol + 2 + n);
        c.buf = c.buf.subarray(eol + 2 + n + 2);
        const reply = a.length === 3 ? a[1] : "";
        this.published.push({ subject: a[0], reply, data: data.toString(), at: Date.now() });
        this._route(a[0], reply, Buffer.from(data));
        this.onPub?.(this.published.at(-1));
        continue;
      }
      c.buf = c.buf.subarray(eol + 2);
      if (op.toUpperCase() === "PING") c.sock.write("PONG\r\n");
      else if (op.toUpperCase() === "SUB") c.subs.set(a[a.length - 1], a[0]);
      else if (op.toUpperCase() === "UNSUB") c.subs.delete(a[0]);
    }
  }
}

function matches(pattern, subject) {
  const p = pattern.split(".");
  const s = subject.split(".");
  for (let i = 0; i < p.length; i++) {
    if (p[i] === ">") return s.length > i;
    if (i >= s.length || (p[i] !== "*" && p[i] !== s[i])) return false;
  }
  return p.length === s.length;
}

export async function until(fn, what = "condition", ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
