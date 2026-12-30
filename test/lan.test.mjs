// Unit tests for serverless LAN signaling codec and WebRTC DataChannel host/guest routing.
import assert from "node:assert/strict";
import { decodePackets, decodeSeatPackets, encodePackets, encodeSeatPackets } from "../relay/src/protocol.js";
import { decodeLanCode, encodeLanAnswer, encodeLanOffer, isLanAnswer, isLanOffer } from "../src/net/lan-code.js";
import { LanGuest, LanHost } from "../src/net/lan.js";

// 1. Codec round-trip tests
const sampleSdp = [
  "v=0",
  "o=- 123456789 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
  "c=IN IP4 0.0.0.0",
  "a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host",
  "",
].join("\r\n");

const offerCode = await encodeLanOffer({ seat: 2, slug: "kino", horde: true, guns: "cs", sdp: sampleSdp });
assert.ok(isLanOffer(offerCode), "offer starts with LANO1-");
assert.ok(!isLanAnswer(offerCode), "offer is not an answer");

// Survives chat-app line wraps & spaces
const wrapped = offerCode.match(/.{1,30}/g).join("\n  ");
const decodedOffer = await decodeLanCode(wrapped);
assert.deepEqual(decodedOffer, { kind: "offer", seat: 2, slug: "kino", horde: true, guns: "cs", sdp: sampleSdp });

const answerCode = await encodeLanAnswer({ seat: 2, sdp: sampleSdp });
assert.ok(isLanAnswer(answerCode), "answer starts with LANA1-");
const decodedAnswer = await decodeLanCode(answerCode);
assert.deepEqual(decodedAnswer, { kind: "answer", seat: 2, sdp: sampleSdp });

assert.equal(await decodeLanCode("not-a-code"), null);
assert.equal(await decodeLanCode("LANO1-!!!invalid!!!"), null);

// 2. End-to-end LanHost <-> LanGuest handshake & packet routing with an in-memory RTCPeerConnection pair
const peersBySdp = new Map();
let nextId = 1;

class FakeDataChannel {
  constructor(label) {
    this.label = label;
    this.readyState = "connecting";
    this.binaryType = "arraybuffer";
    this.peer = null;
    this.onopen = null;
    this.onclose = null;
    this.onmessage = null;
  }
  send(data) {
    if (this.readyState !== "open" || this.peer?.readyState !== "open") throw new Error("not open");
    const payload = data instanceof Uint8Array ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data;
    queueMicrotask(() => this.peer?.onmessage?.({ data: payload }));
  }
  close() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
    if (this.peer && this.peer.readyState !== "closed") {
      this.peer.readyState = "closed";
      this.peer.onclose?.();
    }
  }
}

class FakeRTCPeerConnection {
  constructor(config) {
    assert.deepEqual(config, { iceServers: [] }, "LAN mode must not configure any STUN/TURN servers");
    this.id = nextId++;
    this.iceGatheringState = "complete";
    this.connectionState = "new";
    this.channels = new Map();
    this.localDescription = null;
    this.remoteDescription = null;
    this.ondatachannel = null;
    this.onconnectionstatechange = null;
  }
  addEventListener() {}
  removeEventListener() {}
  createDataChannel(label) {
    const ch = new FakeDataChannel(label);
    this.channels.set(label, ch);
    return ch;
  }
  async createOffer() {
    return { type: "offer", sdp: `${sampleSdp}a=fake-peer:${this.id}\r\n` };
  }
  async createAnswer() {
    return { type: "answer", sdp: `${sampleSdp}a=fake-peer:${this.id}\r\n` };
  }
  async setLocalDescription(desc) {
    this.localDescription = desc;
    peersBySdp.set(desc.sdp, this);
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    const remote = peersBySdp.get(desc.sdp);
    if (desc.type === "answer" && remote) {
      // Link all host-created data channels to the guest
      for (const [label, hostCh] of this.channels) {
        const guestCh = new FakeDataChannel(label);
        hostCh.peer = guestCh;
        guestCh.peer = hostCh;
        remote.channels.set(label, guestCh);
        remote.ondatachannel?.({ channel: guestCh });
        hostCh.readyState = "open";
        guestCh.readyState = "open";
        hostCh.onopen?.();
        guestCh.onopen?.();
      }
      this.connectionState = "connected";
      remote.connectionState = "connected";
    }
  }
  close() {
    for (const ch of this.channels.values()) ch.close();
    this.connectionState = "closed";
  }
}

globalThis.RTCPeerConnection = FakeRTCPeerConnection;

const hostTexts = [];
const hostBins = [];
const guestTexts = [];
const guestBins = [];
const guestSockets = [];

const host = new LanHost({
  onText: (t) => hostTexts.push(JSON.parse(t)),
  onBinary: (buf) => hostBins.push(decodeSeatPackets(buf)),
});
const guest = new LanGuest({
  onText: (t) => guestTexts.push(JSON.parse(t)),
  onBinary: (buf) => guestBins.push(decodePackets(buf)),
  onSocket: (s) => guestSockets.push(s.state),
});

const offer = await host.createOffer(null, { slug: "kino", horde: false, guns: "classic" });
assert.equal(offer.seat, 1);

const answer = await guest.acceptOffer(offer.code);
assert.equal(answer.ok, true);
assert.equal(answer.seat, 1);

const accepted = await host.acceptAnswer(answer.code);
assert.equal(accepted.ok, true);
assert.equal(accepted.seat, 1);

// Flush microtasks for DataChannel message delivery
await new Promise((r) => setTimeout(r, 10));

assert.deepEqual(guestSockets, ["connecting", "open"]);
assert.equal(hostTexts[0]?.t, "peer");
assert.equal(hostTexts[0]?.seat, 1);
assert.equal(hostTexts[0]?.present, true);
assert.equal(guestTexts[0]?.t, "welcome");
assert.equal(guestTexts[0]?.seat, 1);

// Control round-trip
guest.sendControl({ t: "state", phase: "loading", name: "Carlos" });
host.sendControl({ t: "info", slug: "kino", to: 1 });
await new Promise((r) => setTimeout(r, 10));

assert.equal(hostTexts[1]?.t, "state");
assert.equal(hostTexts[1]?.from, 1);
assert.equal(hostTexts[1]?.name, "Carlos");
assert.equal(guestTexts[1]?.t, "info");
assert.equal(guestTexts[1]?.slug, "kino");

// Binary game packet batching round-trip
const guestPkt = new Uint8Array([0xff, 0xff, 0xff, 0xff, 1, 2, 3]);
guest.sendGuestBatch(encodePackets([guestPkt]).buffer);
const hostPkt = new Uint8Array([0xff, 0xff, 0xff, 0xff, 9, 8, 7, 6]);
host.sendHostBatch(encodeSeatPackets([{ seat: 1, packet: hostPkt }]).buffer);
await new Promise((r) => setTimeout(r, 10));

assert.equal(hostBins.length, 1);
assert.equal(hostBins[0][0].seat, 1);
assert.deepEqual([...hostBins[0][0].packet], [...guestPkt]);
assert.equal(guestBins.length, 1);
assert.deepEqual([...guestBins[0][0]], [...hostPkt]);

// Clean disconnect announces peer left
guest.close();
await new Promise((r) => setTimeout(r, 10));
assert.equal(hostTexts.at(-1)?.t, "peer");
assert.equal(hostTexts.at(-1)?.present, false);

host.close();
console.log("LAN codec & P2P transport tests passed!");
