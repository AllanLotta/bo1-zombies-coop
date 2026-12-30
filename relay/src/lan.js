// Same-Wi-Fi LAN discovery & WebRTC signaling inside RoomRelay (no extra Durable Object migration needed).
// Players behind the same router share a hashed public IP room (`lan:<hash>`). Only tiny presence and SDP
// offer/answer messages pass through here; all game packets travel directly browser-to-browser over LAN WebRTC.
import { MAX_TEXT_BYTES, parseControl } from "./protocol.js";

const PEER_ID_PATTERN = /^[a-z0-9]{8,32}$/;
const NAME_MAX = 24;
const SLUG_PATTERN = /^[a-z]{2,16}$/;
const SIGNAL_MAX_BYTES = 16384; // compressed SDP codes are ~400-800 bytes, with generous headroom

const cleanPeerName = (value) => String(value ?? "").replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, NAME_MAX);

/** Handles a `/v1/lan` WebSocket upgrade routed to `RoomRelay` with `x-lan: 1`. */
export function acceptLanPeer(room, request) {
  const url = new URL(request.url);
  const id = url.searchParams.get("id") ?? "";
  if (!PEER_ID_PATTERN.test(id)) return new Response(JSON.stringify({ error: "invalid_peer_id" }), { status: 400 });

  const [client, server] = Object.values(new WebSocketPair());
  const identity = `lan:${id}`;
  for (const old of room.ctx.getWebSockets(identity)) room.close(old, 4001, "Replaced");

  const meta = {
    lan: true,
    id,
    name: cleanPeerName(url.searchParams.get("name")),
    role: url.searchParams.get("role") === "host" ? "host" : "idle",
    slug: SLUG_PATTERN.test(url.searchParams.get("slug") ?? "") ? url.searchParams.get("slug") : null,
    horde: url.searchParams.get("horde") === "1",
    guns: url.searchParams.get("guns") === "cs" ? "cs" : "classic",
    freeSeats: Math.max(0, Math.min(3, Number(url.searchParams.get("free") ?? 3) || 0)),
  };
  room.ctx.acceptWebSocket(server, ["lan", identity]);
  server.serializeAttachment(meta);
  room.tally.add(0, 1);
  broadcastLanPeers(room);
  return new Response(null, { status: 101, webSocket: client });
}

export function onLanMessage(room, socket, info, payload) {
  if (typeof payload !== "string" || payload.length > SIGNAL_MAX_BYTES) return;
  if (!room.take(socket, "text", 10, 20)) return;
  const message = payload.length <= MAX_TEXT_BYTES ? parseControl(payload) : parseLargeSignal(payload);
  if (!message) return;

  switch (message.t) {
    case "lan-update": {
      const next = {
        ...info,
        name: message.name !== undefined ? cleanPeerName(message.name) : info.name,
        role: message.role === "host" ? "host" : message.role === "idle" ? "idle" : info.role,
        slug: message.slug === null ? null : SLUG_PATTERN.test(message.slug ?? "") ? message.slug : info.slug,
        horde: message.horde !== undefined ? Boolean(message.horde) : info.horde,
        guns: message.guns === "cs" ? "cs" : message.guns === "classic" ? "classic" : info.guns,
        freeSeats: message.freeSeats !== undefined ? Math.max(0, Math.min(3, Number(message.freeSeats) || 0)) : info.freeSeats,
      };
      socket.serializeAttachment(next);
      broadcastLanPeers(room);
      break;
    }
    case "lan-join-request":
    case "lan-signal": {
      if (!PEER_ID_PATTERN.test(message.to ?? "")) return;
      const target = room.open(`lan:${message.to}`)[0];
      if (!target) {
        room.send(socket, { t: "lan-error", code: "peer_offline", to: message.to });
        return;
      }
      room.send(target, { ...message, from: info.id, fromName: info.name });
      break;
    }
  }
}

export function onLanLeave(room, socket, info) {
  if (room.open(`lan:${info.id}`, socket).length) return;
  broadcastLanPeers(room, socket);
}

function broadcastLanPeers(room, except) {
  const sockets = room.open("lan", except);
  const peers = sockets
    .map((s) => s.deserializeAttachment())
    .filter((a) => a?.lan && a.id)
    .map(({ id, name, role, slug, horde, guns, freeSeats }) => ({ id, name, role, slug, horde, guns, freeSeats }));
  const frame = JSON.stringify({ t: "lan-peers", peers });
  for (const s of sockets) room.forward(s, frame);
}

function parseLargeSignal(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) && value.t === "lan-signal" ? value : null;
  } catch {
    return null;
  }
}
