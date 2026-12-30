// Integration test for /v1/lan same-Wi-Fi discovery and 1-click invite/join signaling against a running relay.
import assert from "node:assert/strict";

const BASE = process.env.RELAY ?? "http://127.0.0.1:8787";
const WS_BASE = BASE.replace(/^http/, "ws");

function connectLan(params) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/v1/lan?${new URLSearchParams(params)}`);
    const inbox = [];
    const waiters = [];
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      const idx = waiters.findIndex((w) => w.pred(msg));
      if (idx >= 0) waiters.splice(idx, 1)[0].resolve(msg);
      else inbox.push(msg);
    };
    ws.onopen = () =>
      resolve({
        ws,
        send: (msg) => ws.send(JSON.stringify(msg)),
        waitFor: (pred, timeoutMs = 4000) => {
          const idx = inbox.findIndex(pred);
          if (idx >= 0) return Promise.resolve(inbox.splice(idx, 1)[0]);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error("timeout waiting for LAN discovery message")), timeoutMs);
            waiters.push({
              pred,
              resolve: (m) => {
                clearTimeout(timer);
                res(m);
              },
            });
          });
        },
        close: () => ws.close(1000, "done"),
      });
    ws.onerror = (e) => reject(e);
  });
}

const host = await connectLan({ id: "hostpeer1111", name: "Wollygfx", role: "host", slug: "kino", horde: "0", guns: "classic", free: "3" });
const guest = await connectLan({ id: "guestpeer222", name: "Carlos", role: "idle", slug: "", horde: "0", guns: "classic", free: "0" });

// Both peers see each other on the same Wi-Fi
const hostPeers = await host.waitFor((m) => m.t === "lan-peers" && m.peers.some((p) => p.id === "guestpeer222"));
assert.equal(hostPeers.peers.find((p) => p.id === "guestpeer222")?.name, "Carlos");

const guestPeers = await guest.waitFor((m) => m.t === "lan-peers" && m.peers.some((p) => p.id === "hostpeer1111"));
const listedHost = guestPeers.peers.find((p) => p.id === "hostpeer1111");
assert.equal(listedHost?.role, "host");
assert.equal(listedHost?.slug, "kino");
assert.equal(listedHost?.freeSeats, 3);

// Guest sends a 1-click join request -> Host receives it
guest.send({ t: "lan-join-request", to: "hostpeer1111" });
const req = await host.waitFor((m) => m.t === "lan-join-request");
assert.equal(req.from, "guestpeer222");
assert.equal(req.fromName, "Carlos");

// Host replies with an offer signal -> Guest receives it
host.send({ t: "lan-signal", to: "guestpeer222", kind: "offer", code: "LANO1-test", autoAccept: true });
const offer = await guest.waitFor((m) => m.t === "lan-signal" && m.kind === "offer");
assert.equal(offer.from, "hostpeer1111");
assert.equal(offer.code, "LANO1-test");
assert.equal(offer.autoAccept, true);

// Guest sends answer signal -> Host receives it
guest.send({ t: "lan-signal", to: "hostpeer1111", kind: "answer", code: "LANA1-test" });
const answer = await host.waitFor((m) => m.t === "lan-signal" && m.kind === "answer");
assert.equal(answer.from, "guestpeer222");
assert.equal(answer.code, "LANA1-test");

guest.close();
const afterLeave = await host.waitFor((m) => m.t === "lan-peers" && !m.peers.some((p) => p.id === "guestpeer222"));
assert.ok(afterLeave);

host.close();
console.log("LAN /v1/lan discovery integration tests passed!");
