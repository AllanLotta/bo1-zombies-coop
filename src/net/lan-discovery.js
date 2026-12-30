// Same-Wi-Fi LAN discovery & 1-click signaling client (connects to /v1/lan on the relay).
// Only presence and tiny WebRTC offer/answer messages use this socket; all game packets travel directly over LAN WebRTC.
import { createGuestId } from "../../relay/src/protocol.js";

const PEER_ID_KEY = "bo1coop:lanPeerId";

export function lanPeerId() {
  try {
    let id = sessionStorage.getItem(PEER_ID_KEY);
    if (!id) {
      id = createGuestId();
      sessionStorage.setItem(PEER_ID_KEY, id);
    }
    return id;
  } catch {
    return createGuestId();
  }
}

export function lanSocketUrl(relayBase, params) {
  const url = new URL(relayBase);
  url.protocol = url.protocol === "http:" || url.protocol === "ws:" ? "ws:" : "wss:";
  url.pathname = "/v1/lan";
  url.search = new URLSearchParams(params).toString();
  return url.toString();
}

export class LanDiscovery {
  constructor({ relay, id, meta, onPeers, onSignal, onJoinRequest }) {
    this.relay = relay;
    this.id = id;
    this.meta = meta;
    this.onPeers = onPeers ?? (() => {});
    this.onSignal = onSignal ?? (() => {});
    this.onJoinRequest = onJoinRequest ?? (() => {});
    this.socket = null;
    this.peers = [];
    this.state = "idle"; // idle | connecting | open | unsupported | closed
    this.everOpened = false;
    this.closed = false;
    this.retries = 0;
    this.lastMetaKey = "";
    this.pendingSends = [];
  }

  start() {
    if (this.closed || this.socket) return;
    this.open();
  }

  open() {
    if (this.closed) return;
    this.state = "connecting";
    let socket;
    try {
      const m = this.meta();
      socket = new WebSocket(
        lanSocketUrl(this.relay, {
          id: this.id,
          name: m.name ?? "",
          role: m.role ?? "idle",
          slug: m.slug ?? "",
          horde: m.horde ? "1" : "0",
          guns: m.guns ?? "classic",
          free: String(m.freeSeats ?? 0),
        }),
      );
    } catch {
      this.state = "unsupported";
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.everOpened = true;
      this.retries = 0;
      this.state = "open";
      this.lastMetaKey = JSON.stringify(this.meta());
      while (this.pendingSends.length) this.send(this.pendingSends.shift());
    };
    socket.onmessage = ({ data }) => {
      if (typeof data !== "string") return;
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (msg.t === "lan-peers" && Array.isArray(msg.peers)) {
        this.peers = msg.peers.filter((p) => p.id && p.id !== this.id);
        this.onPeers(this.peers);
      } else if (msg.t === "lan-signal") {
        this.onSignal(msg);
      } else if (msg.t === "lan-join-request") {
        this.onJoinRequest(msg);
      }
    };
    socket.onclose = (event) => {
      if (this.socket === socket) this.socket = null;
      if (this.closed) return;
      // Older relays without /v1/lan reject the upgrade before opening: degrade silently to manual copy/paste.
      if (!this.everOpened || event.code === 4001 || event.code === 4005) {
        this.state = "unsupported";
        this.peers = [];
        this.onPeers([]);
        return;
      }
      this.state = "connecting";
      setTimeout(() => this.open(), Math.min(5000, 500 * 2 ** this.retries));
      this.retries += 1;
    };
    socket.onerror = () => {};
  }

  /** Pushes updated presence (name, role, map, free seats) when anything changes. */
  sync() {
    if (this.state !== "open") return;
    const m = this.meta();
    const key = JSON.stringify(m);
    if (key === this.lastMetaKey) return;
    this.lastMetaKey = key;
    this.send({ t: "lan-update", ...m });
  }

  send(message) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      try {
        this.socket.send(JSON.stringify(message));
        return true;
      } catch {
        return false;
      }
    }
    if (!this.closed && this.state !== "unsupported" && this.pendingSends.length < 8) {
      this.pendingSends.push(message);
      if (!this.socket) this.open();
    }
    return false;
  }

  sendSignal(to, kind, payload) {
    return this.send({ t: "lan-signal", to, kind, ...payload });
  }

  requestJoin(hostId) {
    return this.send({ t: "lan-join-request", to: hostId });
  }

  close() {
    this.closed = true;
    this.state = "closed";
    this.peers = [];
    try {
      this.socket?.close(1000, "bye");
    } catch {
      // ignore
    }
    this.socket = null;
  }
}
