"use strict";
// Forwards TikTok LIVE chat, follows and gifts to Minecraft through the bot.
//
// The TikTok side is OFF until TechnoSword290 types in Minecraft chat:
//   "tiktok start" -> bot starts watching the account and joins the LIVE once it is online
//   "tiktok stop"  -> bot disconnects and stops watching
// Only TechnoSword290 (Java) and .TechnoSword290 (Geyser/Bedrock) can do this.
const tiktok = require("tiktok-live-connector");
const { TikTokLiveConnection, WebcastEvent } = tiktok;

const USERNAME = (process.env.TIKTOK_USERNAME || "veylorasmpz").replace(/^@/, "").trim();
const POLL_MS = Math.max(30, Number(process.env.TIKTOK_POLL_SECONDS) || 60) * 1000;
const CONTROLLER = "TechnoSword290"; // Java name; Geyser/Floodgate adds a leading "."

// Matches chat lines like:
//   <TechnoSword290> tiktok start        (vanilla)
//   [Owner] .TechnoSword290 » tiktok stop (rank tags + Geyser dot)
//   Owner TechnoSword290: Tiktok Start    (single rank word)
// The controller's name must be the FIRST name on the line, so another player
// cannot fake it by typing "TechnoSword290: tiktok start" inside their own message.
const COMMAND_RE = new RegExp(
  "^(?:[\\[({][^\\])}]*[\\])}]\\s*)*" + // [Owner] (VIP) {Tag}
    "(?:[^\\s:»›→|<>\\[\\](){}-]+\\s+)?" + // optional single rank word
    "<?\\.?" + CONTROLLER + ">?\\s*" +
    "[:»›→|>-]*\\s*" +
    "tiktok\\s+(start|stop)\\s*$",
  "i"
);

// Removing line breaks stops a viewer from sneaking a /command onto a second line.
const clean = (text) =>
  String(text || "").replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029§]/g, " ").trim();

module.exports = function startTikTok(getBot, log) {
  const queue = [];
  let currentBot = null;
  let readyAt = 0;
  const hooked = new WeakSet();

  let armed = false; // true between "tiktok start" and "tiktok stop"
  let live = null; // active connection to the LIVE
  let pollTimer = null;
  let checking = false;
  let lastNote = "";

  const push = (text) => {
    queue.push(text.slice(0, 200));
    if (queue.length > 20) queue.shift();
  };

  // Log a status line only when it changes, so waiting for a live doesn't spam the logs.
  const note = (key, message) => {
    if (key === lastNote) return;
    lastNote = key;
    log(message);
  };

  // ---------- Minecraft chat -> start/stop ----------
  const onMinecraftChat = (raw) => {
    const text = String(raw || "").replace(/§[0-9a-fk-or]/gi, "").trim();
    const m = COMMAND_RE.exec(text);
    if (!m) return;
    if (m[1].toLowerCase() === "start") start();
    else stop();
  };

  // One message every 1.5s to avoid spam kicks
  setInterval(() => {
    const bot = getBot();
    if (!bot) return;
    if (bot !== currentBot) {
      currentBot = bot;
      readyAt = Date.now() + 15000; // give AuthMe time to log the bot in
    }
    if (!hooked.has(bot)) {
      hooked.add(bot);
      bot.on("messagestr", (message, position) => {
        if (position === "game_info") return; // action bar
        onMinecraftChat(message);
      });
    }
    if (Date.now() < readyAt || !queue.length) return;
    try {
      bot.chat(queue.shift());
    } catch (e) {
      log(`[TikTok] Could not send chat: ${e.message}`);
    }
  }, 1500);

  // ---------- TikTok connection ----------
  const makeConnection = () =>
    new TikTokLiveConnection(USERNAME, {
      processInitialData: false,
      signApiKey: process.env.EULER_API_KEY || undefined,
    });

  async function teardown(conn) {
    if (!conn) return;
    try {
      conn.removeAllListeners();
      conn.on("error", () => {}); // an 'error' with no listener would crash Node
      await Promise.resolve(conn.disconnect());
    } catch (_) {
      /* already closed */
    }
  }

  const schedule = () => {
    if (!armed || pollTimer) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      check();
    }, POLL_MS);
  };

  const isOfflineError = (e) =>
    /isn'?t online|not online|offline|user.*not.*live/i.test(`${e && e.name} ${e && e.message}`);

  async function onLost(conn, why) {
    if (live !== conn) return; // stale connection, ignore
    live = null;
    await teardown(conn);
    if (!armed) return;
    log(`[TikTok] ${why}. Watching for the next live.`);
    push("[TikTok] Live ended. Waiting for the next one.");
    lastNote = "offline";
    schedule();
  }

  async function attach(conn) {
    conn.on(WebcastEvent.CHAT, (d) =>
      push(`[TikTok] ${clean(d.user?.nickname)}: ${clean(d.content || d.comment)}`));
    conn.on(WebcastEvent.FOLLOW, (d) =>
      push(`[TikTok] ${clean(d.user?.nickname)} followed!`));
    conn.on(WebcastEvent.GIFT, (d) => {
      const gift = d.gift || {};
      if (gift.type === 1 && !d.repeatEnd) return; // wait for the combo to end
      push(`[TikTok] ${clean(d.user?.nickname)} sent ${d.repeatCount || 1}x ${clean(gift.name) || "a gift"}`);
    });
    conn.on(WebcastEvent.STREAM_END || "streamEnd", () => onLost(conn, "Live ended"));
    conn.on("disconnected", () => onLost(conn, "Disconnected"));
    conn.on("error", (e) => log(`[TikTok] ${e.info || ""} ${e.exception?.message || e.message || ""}`));

    try {
      await conn.connect();
      if (!armed) return teardown(conn); // stopped while we were connecting
      live = conn;
      lastNote = "connected";
      log(`[TikTok] Connected to @${USERNAME}`);
      push(`[TikTok] Connected to @${USERNAME}'s live!`);
    } catch (e) {
      await teardown(conn);
      if (isOfflineError(e)) note("offline", `[TikTok] @${USERNAME} is not live. Checking again every ${POLL_MS / 1000}s.`);
      else note("fail:" + e.message, `[TikTok] Failed: ${e.name}: ${e.message}. Retrying in ${POLL_MS / 1000}s`);
      schedule();
    }
  }

  // Asks TikTok if the account is live first, so we never try to join an offline room.
  async function check() {
    if (!armed || live || checking) return;
    checking = true;
    try {
      const conn = makeConnection();
      let online = true; // if we can't tell, let connect() decide
      if (typeof conn.fetchIsLive === "function") {
        try {
          online = await conn.fetchIsLive();
        } catch (e) {
          online = true;
        }
      }
      if (!armed) return;
      if (!online) {
        note("offline", `[TikTok] @${USERNAME} is not live. Checking again every ${POLL_MS / 1000}s.`);
        schedule();
        return;
      }
      await attach(conn);
    } finally {
      checking = false;
    }
  }

  function start() {
    if (armed) {
      push("[TikTok] Already watching for the live.");
      return;
    }
    armed = true;
    lastNote = "";
    log(`[TikTok] Start requested in Minecraft chat. Watching @${USERNAME}.`);
    push(`[TikTok] Watching @${USERNAME}. I'll join when the live starts.`);
    check();
  }

  async function stop() {
    if (!armed) {
      push("[TikTok] Already stopped.");
      return;
    }
    armed = false;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    const conn = live;
    live = null;
    await teardown(conn);
    lastNote = "";
    log("[TikTok] Stop requested in Minecraft chat. Not watching for lives.");
    push("[TikTok] Stopped. Not watching for lives.");
  }

  if (process.env.TIKTOK_AUTOSTART === "true") start();
  else log('[TikTok] Idle. Type "tiktok start" in Minecraft chat (as TechnoSword290) to begin.');

  return { start, stop, onMinecraftChat }; // exported for testing
};
