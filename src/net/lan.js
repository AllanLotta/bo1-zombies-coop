// Serverless LAN transport over WebRTC DataChannels (iceServers: []).
// Zero external servers: browsers connect directly across the local Wi-Fi / Ethernet network.
// Each peer connection carries two DataChannels:
//   - "ctrl": ordered & reliable, for JSON control messages (lobby, pause, ping, game info)
//   - "pkts": unordered & unreliable (maxRetransmits: 0), for fast UDP-like BO1 game packet batches
import { decodePackets, decodeSeatPackets, encodePackets, encodeSeatPackets, MAX_GUESTS, PROTOCOL_VERSION } from "../../relay/src/protocol.js";
import { decodeLanCode, encodeLanAnswer, encodeLanOffer } from "./lan-code.js";

const ICE_CONFIG = { iceServers: [] };
const ICE_WAIT_MS = 2000;

/** Waits for local LAN ICE candidates to finish gathering (usually <150 ms with iceServers: []). */
function waitForIce(pc, timeoutMs = ICE_WAIT_MS) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onState);
      pc.removeEventListener("icecandidate", onCandidate);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const onCandidate = (event) => {
      if (event.candidate === null) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener("icegatheringstatechange", onState);
    pc.addEventListener("icecandidate", onCandidate);
  });
}

function asUint8(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/**
 * Host side of the LAN transport: manages up to MAX_GUESTS direct WebRTC peer connections.
 * Presents the exact same control/binary contract to the pump worker as the relay server did.
 */
export class LanHost {
  constructor({ onText, onBinary, onChange }) {
    this.onText = onText;
    this.onBinary = onBinary;
    this.onChange = onChange ?? (() => {});
    this.slots = new Map(); // seat -> { seat, pc, ctrl, pkts, state, offerCode, announced }
    this.closed = false;
  }

  /** Lowest seat (1..MAX_GUESTS) not currently open or in a handshake. */
  nextFreeSeat() {
    for (let s = 1; s <= MAX_GUESTS; s += 1) {
      const slot = this.slots.get(s);
      if (!slot || slot.state === "closed") return s;
    }
    return 0;
  }

  /** Any slot currently waiting for a guest's Answer code. */
  pendingOffer() {
    for (const slot of this.slots.values()) {
      if (slot.state === "gathering" || slot.state === "offering" || slot.state === "connecting") return slot;
    }
    return null;
  }

  async createOffer(seat, mapInfo) {
    if (this.closed) throw new Error("closed");
    const targetSeat = seat || this.nextFreeSeat();
    if (!targetSeat) throw new Error("room_full");
    this.dropSlot(targetSeat);

    const pc = new RTCPeerConnection(ICE_CONFIG);
    const ctrl = pc.createDataChannel("ctrl", { ordered: true });
    const pkts = pc.createDataChannel("pkts", { ordered: false, maxRetransmits: 0 });
    pkts.binaryType = "arraybuffer";

    const slot = { seat: targetSeat, pc, ctrl, pkts, state: "gathering", offerCode: null, announced: false };
    this.slots.set(targetSeat, slot);
    this.wireSlot(slot);
    this.onChange();

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIce(pc);
    if (this.slots.get(targetSeat) !== slot || this.closed) return null;

    const code = await encodeLanOffer({
      seat: targetSeat,
      slug: mapInfo?.slug ?? null,
      horde: Boolean(mapInfo?.horde),
      guns: mapInfo?.guns ?? "classic",
      sdp: pc.localDescription.sdp,
    });
    slot.offerCode = code;
    slot.state = "offering";
    this.onChange();
    return { seat: targetSeat, code };
  }

  async acceptAnswer(text) {
    const decoded = await decodeLanCode(text);
    if (!decoded || decoded.kind !== "answer") return { ok: false, reason: "bad_answer" };
    const slot = this.slots.get(decoded.seat);
    if (!slot || slot.state !== "offering") return { ok: false, reason: "no_pending_offer", seat: decoded.seat };
    slot.state = "connecting";
    this.onChange();
    await slot.pc.setRemoteDescription({ type: "answer", sdp: decoded.sdp });
    return { ok: true, seat: decoded.seat };
  }

  cancelOffer(seat) {
    const slot = seat ? this.slots.get(seat) : this.pendingOffer();
    if (slot && slot.state !== "open") this.dropSlot(slot.seat);
  }

  wireSlot(slot) {
    const { seat, pc, ctrl, pkts } = slot;
    const maybeOpen = () => {
      if (this.slots.get(seat) !== slot || slot.announced) return;
      if (ctrl.readyState !== "open" || pkts.readyState !== "open") return;
      slot.state = "open";
      slot.offerCode = null;
      slot.announced = true;
      // Tell the guest its seat, and tell the host session that this seat arrived.
      this.sendRawText(ctrl, JSON.stringify({ t: "welcome", v: PROTOCOL_VERSION, role: "guest", seat, peer: true }));
      this.onText(JSON.stringify({ t: "peer", seat, present: true }));
      this.onChange();
    };
    const onDown = () => {
      if (this.slots.get(seat) !== slot) return;
      this.dropSlot(seat);
    };

    ctrl.onopen = maybeOpen;
    pkts.onopen = maybeOpen;
    ctrl.onclose = onDown;
    pkts.onclose = onDown;
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") onDown();
    };
    ctrl.onmessage = ({ data }) => {
      if (typeof data !== "string" || this.slots.get(seat) !== slot) return;
      try {
        const msg = JSON.parse(data);
        if (msg && typeof msg === "object") this.onText(JSON.stringify({ ...msg, from: seat }));
      } catch {
        // ignore malformed control frame
      }
    };
    pkts.onmessage = ({ data }) => {
      if (this.slots.get(seat) !== slot) return;
      const bytes = asUint8(data);
      if (!bytes) return;
      const packets = decodePackets(bytes);
      if (!packets?.length) return;
      const batch = encodeSeatPackets(packets.map((packet) => ({ seat, packet })));
      this.onBinary(batch.buffer);
    };
  }

  dropSlot(seat) {
    const slot = this.slots.get(seat);
    if (!slot) return;
    this.slots.delete(seat);
    const wasAnnounced = slot.announced;
    slot.state = "closed";
    try {
      slot.ctrl?.close();
    } catch {
      // ignore
    }
    try {
      slot.pkts?.close();
    } catch {
      // ignore
    }
    try {
      slot.pc?.close();
    } catch {
      // ignore
    }
    if (wasAnnounced && !this.closed) this.onText(JSON.stringify({ t: "peer", seat, present: false }));
    this.onChange();
  }

  sendControl(message) {
    const payload = JSON.stringify(message);
    if (message.to !== undefined) {
      const slot = this.slots.get(message.to);
      if (slot?.state === "open") this.sendRawText(slot.ctrl, payload);
      return;
    }
    for (const slot of this.slots.values()) {
      if (slot.state === "open") this.sendRawText(slot.ctrl, payload);
    }
  }

  sendHostBatch(arrayBuffer) {
    const items = decodeSeatPackets(arrayBuffer);
    if (!items?.length) return;
    const perSeat = new Map();
    for (const { seat, packet } of items) {
      if (!perSeat.has(seat)) perSeat.set(seat, []);
      perSeat.get(seat).push(packet);
    }
    for (const [seat, packets] of perSeat) {
      const slot = this.slots.get(seat);
      if (slot?.state === "open" && slot.pkts.readyState === "open") {
        try {
          slot.pkts.send(encodePackets(packets));
        } catch {
          // channel closing
        }
      }
    }
  }

  sendRawText(channel, text) {
    if (channel?.readyState !== "open") return;
    try {
      channel.send(text);
    } catch {
      // channel closing
    }
  }

  close() {
    this.closed = true;
    for (const seat of [...this.slots.keys()]) this.dropSlot(seat);
  }
}

/**
 * Guest side of the LAN transport: connects directly to the host's RTCPeerConnection.
 */
export class LanGuest {
  constructor({ onText, onBinary, onSocket, onChange }) {
    this.onText = onText;
    this.onBinary = onBinary;
    this.onSocket = onSocket;
    this.onChange = onChange ?? (() => {});
    this.pc = null;
    this.ctrl = null;
    this.pkts = null;
    this.seat = null;
    this.answerCode = null;
    this.state = "idle"; // idle | gathering | answering | open | closed
    this.closed = false;
  }

  async acceptOffer(text) {
    const decoded = await decodeLanCode(text);
    if (!decoded || decoded.kind !== "offer") return { ok: false, reason: "bad_offer" };
    this.resetPeer();

    const pc = new RTCPeerConnection(ICE_CONFIG);
    this.pc = pc;
    this.seat = decoded.seat;
    this.state = "gathering";
    this.onSocket({ state: "connecting" });
    this.onChange();

    const maybeOpen = () => {
      if (this.pc !== pc || this.state === "open") return;
      if (this.ctrl?.readyState !== "open" || this.pkts?.readyState !== "open") return;
      this.state = "open";
      this.answerCode = null;
      this.onSocket({ state: "open" });
      this.onChange();
    };
    const onDown = () => {
      if (this.pc !== pc) return;
      const wasOpen = this.state === "open";
      this.resetPeer();
      if (wasOpen && !this.closed) this.onSocket({ state: "closed", code: 1000, reason: "LAN peer disconnected" });
      this.onChange();
    };

    pc.ondatachannel = ({ channel }) => {
      if (channel.label === "ctrl") {
        this.ctrl = channel;
        channel.onopen = maybeOpen;
        channel.onclose = onDown;
        channel.onmessage = ({ data }) => {
          if (typeof data === "string" && this.pc === pc) this.onText(data);
        };
      } else if (channel.label === "pkts") {
        this.pkts = channel;
        channel.binaryType = "arraybuffer";
        channel.onopen = maybeOpen;
        channel.onclose = onDown;
        channel.onmessage = ({ data }) => {
          if (this.pc !== pc) return;
          const bytes = asUint8(data);
          if (!bytes) return;
          // Copy into a standalone ArrayBuffer so it can be transferred to the worker.
          const copy = bytes.slice();
          this.onBinary(copy.buffer);
        };
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") onDown();
    };

    await pc.setRemoteDescription({ type: "offer", sdp: decoded.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIce(pc);
    if (this.pc !== pc || this.closed) return { ok: false, reason: "cancelled" };

    const code = await encodeLanAnswer({ seat: decoded.seat, sdp: pc.localDescription.sdp });
    this.answerCode = code;
    this.state = "answering";
    this.onChange();
    return { ok: true, seat: decoded.seat, code };
  }

  sendControl(message) {
    if (this.ctrl?.readyState !== "open") return;
    try {
      this.ctrl.send(JSON.stringify(message));
    } catch {
      // ignore
    }
  }

  sendGuestBatch(arrayBuffer) {
    if (this.pkts?.readyState !== "open") return;
    try {
      this.pkts.send(arrayBuffer);
    } catch {
      // ignore
    }
  }

  resetPeer() {
    try {
      this.ctrl?.close();
    } catch {
      // ignore
    }
    try {
      this.pkts?.close();
    } catch {
      // ignore
    }
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    this.pc = null;
    this.ctrl = null;
    this.pkts = null;
    this.answerCode = null;
    this.state = "closed";
  }

  close() {
    this.closed = true;
    this.resetPeer();
  }
}
