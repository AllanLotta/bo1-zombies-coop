// Compact serverless signaling codes for LAN WebRTC handshakes.
// Compresses JSON payloads (SDP + map metadata) with raw deflate and URL-safe Base64 so they are easy to copy/paste.
import { MAX_GUESTS } from "../../relay/src/protocol.js";

const OFFER_PREFIX = "LANO1-";
const ANSWER_PREFIX = "LANA1-";

function toBase64Url(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text) {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

async function pipeStream(bytes, stream) {
  const writer = stream.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const chunks = [];
  const reader = stream.readable.getReader();
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Strips whitespace/newlines that chat apps sometimes insert when wrapping long codes. */
export function cleanLanCode(text) {
  return typeof text === "string" ? text.replace(/\s+/g, "") : "";
}

export function isLanOffer(text) {
  return cleanLanCode(text).startsWith(OFFER_PREFIX);
}

export function isLanAnswer(text) {
  return cleanLanCode(text).startsWith(ANSWER_PREFIX);
}

/** Encodes a Host LAN Offer into a copyable `LANO1-...` string. */
export async function encodeLanOffer({ seat, slug, horde, guns, sdp }) {
  const payload = { t: "o", s: seat, m: slug ?? "", h: horde ? 1 : 0, g: guns === "cs" ? "cs" : "classic", d: sdp };
  const raw = new TextEncoder().encode(JSON.stringify(payload));
  const compressed = await pipeStream(raw, new CompressionStream("deflate-raw"));
  return OFFER_PREFIX + toBase64Url(compressed);
}

/** Encodes a Guest LAN Answer into a copyable `LANA1-...` string. */
export async function encodeLanAnswer({ seat, sdp }) {
  const payload = { t: "a", s: seat, d: sdp };
  const raw = new TextEncoder().encode(JSON.stringify(payload));
  const compressed = await pipeStream(raw, new CompressionStream("deflate-raw"));
  return ANSWER_PREFIX + toBase64Url(compressed);
}

/** Decodes either a Host Offer (`LANO1-...`) or Guest Answer (`LANA1-...`). Returns null if malformed. */
export async function decodeLanCode(input) {
  const cleaned = cleanLanCode(input);
  let expected;
  let body;
  if (cleaned.startsWith(OFFER_PREFIX)) {
    expected = "o";
    body = cleaned.slice(OFFER_PREFIX.length);
  } else if (cleaned.startsWith(ANSWER_PREFIX)) {
    expected = "a";
    body = cleaned.slice(ANSWER_PREFIX.length);
  } else {
    return null;
  }
  try {
    const compressed = fromBase64Url(body);
    const raw = await pipeStream(compressed, new DecompressionStream("deflate-raw"));
    const data = JSON.parse(new TextDecoder().decode(raw));
    if (!data || typeof data !== "object" || data.t !== expected) return null;
    if (!Number.isInteger(data.s) || data.s < 1 || data.s > MAX_GUESTS) return null;
    if (typeof data.d !== "string" || !data.d.includes("v=0")) return null;
    if (expected === "o") {
      return {
        kind: "offer",
        seat: data.s,
        slug: typeof data.m === "string" && data.m ? data.m : null,
        horde: Boolean(data.h),
        guns: data.g === "cs" ? "cs" : "classic",
        sdp: data.d,
      };
    }
    return { kind: "answer", seat: data.s, sdp: data.d };
  } catch {
    return null;
  }
}
