const http = require('http');
const mineflayer = require('mineflayer');
const fileConfig = require('./config.json');

// Environment variables (set them on Render) override config.json
const config = {
  serverHost: process.env.SERVER_HOST || fileConfig.serverHost,
  serverPort: Number(process.env.SERVER_PORT || fileConfig.serverPort || 25565),
  botUsername: process.env.BOT_USERNAME || fileConfig.botUsername,
  botChunk: Number(process.env.BOT_CHUNK || fileConfig.botChunk || 1),
  joinIntervalMinutes: Number(process.env.JOIN_INTERVAL_MINUTES || fileConfig.joinIntervalMinutes || 10),
  stayDurationSeconds: Number(process.env.STAY_DURATION_SECONDS || fileConfig.stayDurationSeconds || 60)
};

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const STEP_INTERVAL = 1500;
const JUMP_DURATION = 500;
const CONNECT_TIMEOUT = 30 * SECOND;

let activeBot = null;
let lastJoinAt = null;
let lastResult = 'not joined yet';
let nextJoinAt = null;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function joinSession() {
  if (activeBot) {
    log('Previous session still active, skipping this cycle.');
    return;
  }

  log(`Joining ${config.serverHost}:${config.serverPort} as ${config.botUsername}...`);
  lastJoinAt = Date.now();

  const bot = mineflayer.createBot({
    host: config.serverHost,
    port: config.serverPort,
    username: config.botUsername,
    auth: 'offline',
    version: false,
    viewDistance: config.botChunk
  });
  activeBot = bot;

  let ended = false;
  let spawned = false;
  let connectTimer;
  let leaveTimer;
  let movementTimer;
  let jumpTimer;

  function cleanup() {
    clearTimeout(connectTimer);
    clearTimeout(leaveTimer);
    clearTimeout(movementTimer);
    clearTimeout(jumpTimer);
  }

  // Newer protocol versions need a tick_end packet after movement packets
  bot.once('inject_allowed', () => {
    const needsTickEnd = bot.supportFeature('sendsClientTickEndPacket');
    const writePacket = bot._client.write.bind(bot._client);
    bot._client.write = (name, packet) => {
      const result = writePacket(name, packet);
      if (needsTickEnd && bot._client.state === 'play' &&
          ['position', 'position_look', 'look', 'flying'].includes(name)) {
        writePacket('tick_end', {});
      }
      return result;
    };
  });

  function startMovement() {
    let phase = 0;
    bot.setControlState('sneak', true);

    function cycle() {
      if (ended || !bot.entity) return;
      bot.setControlState('forward', phase === 0);
      bot.setControlState('back', phase === 1);
      bot.setControlState('jump', phase === 2);
      if (phase === 2) {
        jumpTimer = setTimeout(() => {
          if (!ended) bot.setControlState('jump', false);
        }, JUMP_DURATION);
      }
      phase = (phase + 1) % 4;
      movementTimer = setTimeout(cycle, STEP_INTERVAL);
    }

    movementTimer = setTimeout(cycle, STEP_INTERVAL);
  }

  connectTimer = setTimeout(() => {
    if (!spawned && !ended) {
      log('Could not join in time, giving up until next cycle.');
      lastResult = 'connect timeout';
      bot.end('timeout');
    }
  }, CONNECT_TIMEOUT);

  bot.on('spawn', () => {
    if (spawned) return; // ignore respawns / world changes
    spawned = true;
    clearTimeout(connectTimer);
    lastResult = 'joined';
    log(`${config.botUsername} joined. Leaving in ${config.stayDurationSeconds}s.`);
    startMovement();

    leaveTimer = setTimeout(() => {
      log('Leaving server.');
      try {
        bot.clearControlStates();
      } catch (err) {
        // connection may already be closing
      }
      lastResult = 'joined and left normally';
      bot.quit();
    }, config.stayDurationSeconds * SECOND);
  });

  bot.on('kicked', (reason) => {
    lastResult = 'kicked';
    log(`Kicked: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`);
  });

  bot.on('error', (err) => {
    lastResult = `error: ${err.code || err.message}`;
    log(`Error: ${err.code || err.message}`);
  });

  bot.on('end', () => {
    if (ended) return;
    ended = true;
    cleanup();
    if (activeBot === bot) activeBot = null;
    log('Disconnected. Waiting for next cycle.');
  });
}

// ---- Join / leave schedule: one join every N minutes ----
const intervalMs = config.joinIntervalMinutes * MINUTE;

function scheduleNext() {
  nextJoinAt = Date.now() + intervalMs;
}

joinSession();
scheduleNext();
setInterval(() => {
  joinSession();
  scheduleNext();
}, intervalMs);

// ---- Tiny web server so Render keeps the service alive ----
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    status: 'ok',
    server: `${config.serverHost}:${config.serverPort}`,
    botOnline: Boolean(activeBot),
    lastJoin: lastJoinAt ? new Date(lastJoinAt).toISOString() : null,
    lastResult,
    nextJoin: nextJoinAt ? new Date(nextJoinAt).toISOString() : null
  }));
}).listen(PORT, () => log(`Web server listening on port ${PORT}`));

// Render free web services sleep after 15 min without traffic: ping ourselves
if (process.env.RENDER_EXTERNAL_URL) {
  setInterval(() => {
    fetch(process.env.RENDER_EXTERNAL_URL).catch(() => {});
  }, 5 * MINUTE);
}

process.on('uncaughtException', (err) => log(`Uncaught: ${err.message}`));
process.on('unhandledRejection', (err) => log(`Unhandled: ${err && err.message}`));
