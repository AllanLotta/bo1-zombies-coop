// Page side of the packet pump: starts the worker (its bundled source is inlined at build time) and relays its
// messages into the session. In LAN mode, bridges the worker to serverless WebRTC DataChannels instead of a WebSocket.
import { PROTOCOL_VERSION } from "../../relay/src/protocol.js";
import { LanGuest, LanHost } from "./lan.js";

export function startPump(session, onControl) {
  const url = URL.createObjectURL(new Blob([__PUMP_WORKER_SOURCE__], { type: "text/javascript" }));
  const worker = new Worker(url, { name: "bo1-coop-pump" });

  let lan = null;
  if (session.lan) {
    const onText = (text) => worker.postMessage({ type: "rx-text", text });
    const onBinary = (buffer) => worker.postMessage({ type: "rx-bin", data: buffer }, [buffer]);
    if (session.mode === "host") {
      lan = new LanHost({ onText, onBinary });
      session.lanPeer = lan;
      session.onSocket({ state: "open" });
      onControl(session, { t: "welcome", v: PROTOCOL_VERSION, role: "host", guests: [] });
    } else {
      lan = new LanGuest({ onText, onBinary, onSocket: (msg) => session.onSocket(msg) });
      session.lanPeer = lan;
    }
  }

  worker.onmessage = ({ data: message }) => {
    if (message.type === "socket") session.onSocket(message);
    else if (message.type === "control") onControl(session, message.message);
    else if (message.type === "stats") session.stats = message.stats;
    else if (message.type === "tx-text" && lan) lan.sendControl(message.message);
    else if (message.type === "tx-bin" && lan) {
      if (session.mode === "host") lan.sendHostBatch(message.data);
      else lan.sendGuestBatch(message.data);
    }
  };
  worker.onerror = (event) => session.fail("workerFailed", event.message);

  if (session.lan) {
    worker.postMessage({ type: "connect-lan", role: session.mode });
  } else {
    worker.postMessage({ type: "connect", relay: session.relay, room: session.room, role: session.mode, guestId: session.guestId });
  }
  return worker;
}

/** Sends a control message to the other player(s) through the relay or LAN peer. */
export function send(session, message) {
  session.pump?.postMessage({ type: "send", message });
}
