"use strict";
// Forwards TikTok LIVE chat, follows and gifts to Minecraft through the bot.
const { TikTokLiveConnection, WebcastEvent } = require("tiktok-live-connector");

const USERNAME = (process.env.TIKTOK_USERNAME || "veylorasmpz").replace(/^@/, "").trim();

// Removing line breaks stops a viewer from sneaking a /command onto a second line.
const clean = (text) =>
  String(text || "").replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029§]/g, " ").trim();

module.exports = function startTikTok(getBot, log) {
  const queue = [];
  let currentBot = null;
  let readyAt = 0;

  const push = (text) => {
    queue.push(text.slice(0, 200));
    if (queue.length > 20) queue.shift();
  };

  // One message every 1.5s to avoid spam kicks
  setInterval(() => {
    const bot = getBot();
    if (!bot) return;
    if (bot !== currentBot) {
      currentBot = bot;
      readyAt = Date.now() + 15000; // give AuthMe time to log the bot in
    }
    if (Date.now() < readyAt || !queue.length) return;
    try {
      bot.chat(queue.shift());
    } catch (e) {
      log(`[TikTok] Could not send chat: ${e.message}`);
    }
  }, 1500);

  let retryTimer = null;
  const retry = () => {
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, 60000);
  };

  async function connect() {
    const live = new TikTokLiveConnection(USERNAME, {
      processInitialData: false,
      signApiKey: process.env.EULER_API_KEY || undefined,
    });
    live.on(WebcastEvent.CHAT, (d) =>
      push(`[TikTok] ${clean(d.user?.nickname)}: ${clean(d.comment)}`));
    live.on(WebcastEvent.FOLLOW, (d) =>
      push(`[TikTok] ${clean(d.user?.nickname)} followed!`));
    live.on(WebcastEvent.GIFT, (d) => {
      const gift = d.giftDetails || {};
      if (gift.giftType === 1 && !d.repeatEnd) return; // wait for the combo to end
      push(`[TikTok] ${clean(d.user?.nickname)} sent ${d.repeatCount || 1}x ${clean(gift.giftName) || "a gift"}`);
    });
    live.on("disconnected", () => {
      log("[TikTok] Disconnected, retrying in 60s");
      retry();
    });
    live.on("error", (e) => log(`[TikTok] ${e.info || ""} ${e.exception?.message || e.message || ""}`));

    try {
      await live.connect();
      log(`[TikTok] Connected to @${USERNAME}`);
    } catch (e) {
      log(`[TikTok] Failed: ${e.name}: ${e.message}. Retrying in 60s`);
      retry();
    }
  }

  connect();
};
