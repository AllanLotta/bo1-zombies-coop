// Entry point, injected into vel.gg's page before its own scripts run (manifest: run_at document_start, world MAIN).
import { createRoomCode, normalizeRoomCode } from "../relay/src/protocol.js";
import { CONNECTION } from "./engine/builds.js";
import { BASE, currentGuns, currentHorde, currentSlug, currentZone, followMovedSite, go, keepSinglePlayer, landingUrl, MAP_SLUGS, paramsFromHash } from "./game/page.js";
import { AIM_SPEEDS, Gamepad } from "./input/gamepad.js";
import { cleanLanCode, decodeLanCode, isLanOffer } from "./net/lan-code.js";
import { LanDiscovery, lanPeerId } from "./net/lan-discovery.js";
import { startPump } from "./net/pump.js";
import { guestTick, moveToHost } from "./session/guest.js";
import { holdStart, hookMain, hookWasm } from "./session/hooks.js";
import { hostTick } from "./session/host.js";
import { onControl } from "./session/messages.js";
import { createSession, LAN_ROOM } from "./session/session.js";
import { Card } from "./ui/card.js";
import { LANG, T } from "./ui/strings.js";
import { view } from "./ui/view.js";
import { DEFAULT_RELAY, inviteLink, normalizeRelay } from "./util/relay.js";
import { createFun, funActions, funTick, watchConsole } from "./fun/fun.js";
import { cleanName, guestIdFor, saveSetting } from "./util/settings.js";
import { checkForUpdate, RELAY_GUIDE } from "./util/updates.js";

const TICK_MS = 50;
const LANG_QUERY = LANG === "pt" ? "?lang=pt#" : "#";
const USAGE_REFRESH_MS = 600000;
const LAN_OFFER_KEY = "bo1coop:lanOffer";
const LAN_HOST_ID_KEY = "bo1coop:lanHostId";

if (!window.__bo1Coop) start();

function start() {
  followMovedSite();
  paramsFromHash();
  const session = createSession();
  window.__bo1Coop = session;
  session.fun = createFun();
  watchConsole(session);
  if (session.mode) keepSinglePlayer(session.room);

  // Both hooks must be in place before vel.gg loads the engine.
  hookWasm(session);
  hookMain(session);

  const card = new Card(actions(session));
  session.card = card;
  card.mount();

  if (session.controller) {
    session.gamepad = new Gamepad({
      // Only while our player is in a game: then the engine takes commands and the menus own the cursor.
      engine: () => {
        const engine = session.engine;
        return engine && session.patched && engine.connectionState() === CONNECTION.active ? { Module: engine.Module, command: (text) => engine.command(text) } : null;
      },
      canvasSize: () => {
        const canvas = document.getElementById("game");
        return { width: canvas?.width || 1280, height: canvas?.height || 720 };
      },
      aimLevel: session.aimLevel,
    });
    session.gamepad.start();
  }

  if (!session.lan) {
    const refreshUsage = () =>
      fetch(`${session.relay}/usage`)
        .then((r) => (r.ok ? r.json() : null))
        .then((usage) => (session.usage = Number.isFinite(usage?.fraction) ? usage : null))
        .catch(() => (session.usage = null));
    refreshUsage();
    setInterval(refreshUsage, USAGE_REFRESH_MS);
    checkForUpdate(session);
  }

  // Same-Wi-Fi LAN discovery: active in solo and LAN sessions (closed automatically once a LAN guest connects).
  if (!session.mode || session.lan) startLanDiscovery(session);

  if (session.mode) {
    if (session.mode === "guest") session.guestId = guestIdFor(session.room);
    session.phase = session.mode === "host" ? "hosting" : "joining-room";
    session.pump = startPump(session, onControl);
    if (session.mode === "host") holdStart(session, card.host);
    if (session.lan && session.mode === "guest") consumePendingLanOffer(session);
  }

  setInterval(() => tick(session), TICK_MS);
}

function tick(session) {
  try {
    if (session.mode === "host") hostTick(session);
    else if (session.mode === "guest") guestTick(session);
    if (session.mode) reportHidden(session);
    if (session.lanDiscovery) {
      if (session.lan && session.mode === "guest" && session.lanPeer?.state === "open") {
        session.lanDiscovery.close();
        session.lanDiscovery = null;
      } else {
        session.lanDiscovery.sync();
      }
    }
    funTick(session);
  } catch (error) {
    session.error = error.message;
    session.note(`tick failed: ${error.stack ?? error}`);
  }
  session.card.render(view(session));
}

/**
 * A hidden tab gets no animation frames, and the engine draws (and runs) its frames from them. Told the tab is hidden,
 * it runs them from a timer on its own thread instead, as vel.gg's own co-op does: a host or guest who switches tabs
 * keeps the game going for everyone.
 */
function reportHidden(session) {
  const input = session.engine?.Module._KB_Input;
  if (!input || session.reportedHidden === document.hidden) return;
  input(8, Number(document.hidden), 0);
  session.reportedHidden = document.hidden;
}

const copy = (session, text, stamp) =>
  navigator.clipboard?.writeText(text).then(
    () => (session[stamp] = Date.now()),
    () => (session.notice = text),
  );

const reloadWithRelay = (relay) => {
  saveSetting("relay", relay);
  location.reload();
};

function startLanDiscovery(session) {
  const discovery = new LanDiscovery({
    relay: session.relay,
    id: lanPeerId(),
    meta: () => {
      const slug = MAP_SLUGS[session.zone ?? currentZone()] ?? currentSlug();
      const freeSeats = session.lan && session.mode === "host" && session.lanPeer ? Math.max(0, 3 - [...session.lanPeer.slots.values()].filter((s) => s.state === "open").length) : 0;
      return {
        name: session.name,
        role: session.lan && session.mode === "host" && slug ? "host" : "idle",
        slug,
        horde: currentHorde(),
        guns: currentGuns(),
        freeSeats,
      };
    },
    onPeers: (peers) => {
      session.lanPeers = peers;
    },
    onJoinRequest: async (msg) => {
      if (!session.lan || session.mode !== "host" || !session.lanPeer) return;
      const slug = MAP_SLUGS[session.zone ?? currentZone()] ?? currentSlug();
      if (!slug) return;
      try {
        const res = await session.lanPeer.createOffer(null, { slug, horde: currentHorde(), guns: currentGuns() });
        if (res?.code) discovery.sendSignal(msg.from, "offer", { code: res.code, slug, horde: currentHorde(), guns: currentGuns(), autoAccept: true });
      } catch (error) {
        session.note(`LAN auto-offer failed: ${error.message}`);
      }
    },
    onSignal: async (msg) => {
      if (msg.kind === "offer" && typeof msg.code === "string") {
        if (msg.autoAccept) {
          await openLanOffer(session, msg.code, msg.from);
        } else if (!session.mode) {
          session.lanInvite = { from: msg.from, fromName: msg.fromName || "", code: msg.code, slug: msg.slug ?? null, horde: Boolean(msg.horde), guns: msg.guns ?? "classic" };
        }
      } else if (msg.kind === "answer" && typeof msg.code === "string" && session.lan && session.mode === "host") {
        const res = await session.lanPeer?.acceptAnswer(msg.code);
        if (res?.ok) session.note(`LAN auto-connected seat ${res.seat}`);
      }
    },
  });
  session.lanDiscovery = discovery;
  discovery.start();
}

async function openLanOffer(session, text, hostPeerId = null) {
  session.notice = null;
  const cleaned = cleanLanCode(text ?? "");
  const decoded = await decodeLanCode(cleaned);
  if (!decoded || decoded.kind !== "offer") {
    session.notice = T.lanBadOffer;
    return;
  }
  if (!decoded.slug) {
    session.notice = T.lanNoMap;
    return;
  }
  const samePage = session.lan && session.mode === "guest" && currentSlug() === decoded.slug && currentHorde() === Boolean(decoded.horde) && currentGuns() === decoded.guns;
  if (samePage && session.lanPeer) {
    const res = await session.lanPeer.acceptOffer(cleaned);
    if (!res?.ok) session.notice = T.lanBadOffer;
    else if (hostPeerId && res.code) session.lanDiscovery?.sendSignal(hostPeerId, "answer", { code: res.code });
    return;
  }
  try {
    sessionStorage.setItem(LAN_OFFER_KEY, cleaned);
    if (hostPeerId) sessionStorage.setItem(LAN_HOST_ID_KEY, hostPeerId);
    else sessionStorage.removeItem(LAN_HOST_ID_KEY);
  } catch {
    session.notice = T.lanStorageError;
    return;
  }
  go(`${BASE}${decoded.slug}?coop=join&coopRoom=${LAN_ROOM}&coopLan=1&mode=single&guns=${decoded.guns}${decoded.horde ? "&horde=1" : ""}${session.relayParam}`);
}

function consumePendingLanOffer(session) {
  let saved;
  let hostId;
  try {
    saved = sessionStorage.getItem(LAN_OFFER_KEY);
    hostId = sessionStorage.getItem(LAN_HOST_ID_KEY);
    if (saved) sessionStorage.removeItem(LAN_OFFER_KEY);
    if (hostId) sessionStorage.removeItem(LAN_HOST_ID_KEY);
  } catch {
    return;
  }
  if (!saved || !session.lanPeer) return;
  session.lanPeer.acceptOffer(saved).then((res) => {
    if (!res?.ok) session.notice = T.lanBadOffer;
    else {
      session.note(`LAN answer ready for seat ${res.seat}`);
      if (hostId && res.code) session.lanDiscovery?.sendSignal(hostId, "answer", { code: res.code });
    }
  }).catch((error) => {
    session.notice = String(error?.message ?? error);
  });
}

/** What each button and field on the card does. */
function actions(session) {
  return {
    hostLan: () => {
      const slug = currentSlug();
      if (slug) {
        go(`${BASE}${slug}?coop=host&coopRoom=${LAN_ROOM}&coopLan=1&mode=single&guns=${currentGuns()}${currentHorde() ? "&horde=1" : ""}${session.relayParam}`);
      } else {
        go(landingUrl(`coop=host&coopRoom=${LAN_ROOM}&coopLan=1${session.relayParam}`));
      }
    },
    joinLan: (text) => openLanOffer(session, text),
    lanJoinNearby: (hostId) => {
      session.notice = T.lanRequestingJoin;
      session.lanDiscovery?.requestJoin(hostId);
    },
    lanInvitePeer: async (peerId) => {
      session.notice = null;
      const slug = MAP_SLUGS[session.zone ?? currentZone()] ?? currentSlug();
      if (!slug) {
        session.notice = T.lanPickMapFirst;
        return;
      }
      try {
        const res = await session.lanPeer?.createOffer(null, { slug, horde: currentHorde(), guns: currentGuns() });
        if (res?.code) {
          session.lanDiscovery?.sendSignal(peerId, "offer", { code: res.code, slug, horde: currentHorde(), guns: currentGuns() });
          session.notice = T.lanInviteSent;
        }
      } catch (error) {
        session.notice = String(error?.message ?? error);
      }
    },
    lanAcceptInvite: async () => {
      const invite = session.lanInvite;
      session.lanInvite = null;
      if (invite?.code) await openLanOffer(session, invite.code, invite.from);
    },
    lanDeclineInvite: () => {
      session.lanInvite = null;
    },
    lanAddPlayer: async () => {
      session.notice = null;
      const slug = MAP_SLUGS[session.zone ?? currentZone()] ?? currentSlug();
      if (!slug) {
        session.notice = T.lanPickMapFirst;
        return;
      }
      try {
        await session.lanPeer?.createOffer(null, { slug, horde: currentHorde(), guns: currentGuns() });
      } catch (error) {
        session.notice = String(error?.message ?? error);
      }
    },
    lanCopyOffer: () => {
      const code = session.lanPeer?.pendingOffer()?.offerCode;
      if (code) copy(session, code, "copiedLanAt");
    },
    lanCancelOffer: () => {
      session.notice = null;
      session.lanPeer?.cancelOffer();
    },
    lanAcceptAnswer: async (text) => {
      session.notice = null;
      const res = await session.lanPeer?.acceptAnswer(text ?? "");
      if (!res?.ok) session.notice = T.lanBadAnswer;
      else session.note(`LAN answer accepted for seat ${res.seat}`);
    },
    lanCopyAnswer: () => {
      const code = session.lanPeer?.answerCode;
      if (code) copy(session, code, "copiedLanAt");
    },
    host: () => go(landingUrl(`coop=host&coopRoom=${createRoomCode()}${session.relayParam}`)),
    join: (text) => {
      if (isLanOffer(text)) {
        openLanOffer(session, text);
        return;
      }
      const code = normalizeRoomCode(text);
      if (code) go(landingUrl(`coop=join&coopRoom=${code}${session.relayParam}`));
      else session.notice = T.notRoomCode;
    },
    copyLink: () => copy(session, inviteLink(session), "copiedLinkAt"),
    copyCode: () => copy(session, session.room, "copiedCodeAt"),
    leave: () => {
      session.lanDiscovery?.close();
      session.lanPeer?.close();
      session.pump?.postMessage({ type: "close" });
      go(location.pathname);
    },
    startNow: () => (session.startAlone = true),
    rejoin: () => location.reload(),
    openUpdate: () => window.open(session.update?.url, "_blank", "noopener"),
    openRelayGuide: () => window.open(`${RELAY_GUIDE.replace("#", LANG_QUERY)}`, "_blank", "noopener"),
    goToHost: () => moveToHost(session, "button"),
    settings: () => (session.showSettings = !session.showSettings),
    saveName: (text) => {
      session.name = cleanName(text);
      saveSetting("name", session.name);
      session.sentPhaseAt = 0; // resend our state, which carries the name
    },
    editRelay: () => (session.editRelay = !session.editRelay),
    // From the over-quota notice: open settings straight at the relay field.
    editRelayNow: () => {
      session.showSettings = true;
      session.editRelay = true;
    },
    saveRelay: (text) => {
      const url = normalizeRelay(text ?? "");
      if (url) reloadWithRelay(url === DEFAULT_RELAY ? "" : url);
      else session.notice = T.notRelay;
    },
    defaultRelay: () => reloadWithRelay(""),
    useInviteRelay: () => reloadWithRelay(session.inviteRelay),
    controller: () => {
      session.controller = !session.controller;
      saveSetting("controller", session.controller ? "1" : "0");
      session.notice = T.controllerReload;
    },
    aimDown: () => setAim(session, session.aimLevel - 1),
    aimUp: () => setAim(session, session.aimLevel + 1),
    ...funActions(session),
  };
}

function setAim(session, level) {
  session.aimLevel = Math.max(0, Math.min(AIM_SPEEDS.length - 1, level));
  if (session.gamepad) session.gamepad.aimLevel = session.aimLevel;
  saveSetting("aim", String(session.aimLevel));
}
