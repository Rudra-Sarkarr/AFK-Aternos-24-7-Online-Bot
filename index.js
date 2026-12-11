const mineflayer = require('mineflayer');
const config = require('./config.json');
const { normalizeAutoSleepConfig, isSleepTime, attachAutoSleep } = require('./autoSleep');

const usernames = (
  Array.isArray(config.usernames) && config.usernames.length > 0
    ? config.usernames
    : [config.username || 'FarmBot']
)
  .map((name) => String(name).trim())
  .filter(Boolean);

if (usernames.length === 0) {
  console.error('No valid usernames found in config.json.');
  process.exit(1);
}

const reconnectDelayMs = Number(config.reconnectDelayMs) || 10000;
const rotateIntervalMs = Number(config.rotateIntervalMs) || 600000; // 10 minutes
const switchDelayMs = Number(config.switchDelayMs) || 3000;
const autoSleepConfig = normalizeAutoSleepConfig(config);

let bot = null;
let reconnectTimer = null;
let rotateTimer = null;
let sleepDisconnectTimer = null;
let morningGreetingTimer = null;
let pendingSleepQuitBot = null;
let pendingSleepRejoinGreeting = false;
let currentIndex = 0;
let isShuttingDown = false;

function clearTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (rotateTimer) {
    clearTimeout(rotateTimer);
    rotateTimer = null;
  }
  if (sleepDisconnectTimer) {
    clearTimeout(sleepDisconnectTimer);
    sleepDisconnectTimer = null;
  }
  if (morningGreetingTimer) {
    clearTimeout(morningGreetingTimer);
    morningGreetingTimer = null;
  }
}

function scheduleRotation() {
  if (usernames.length <= 1 || rotateIntervalMs <= 0) {
    return;
  }

  if (rotateTimer) {
    clearTimeout(rotateTimer);
  }

  const currentName = usernames[currentIndex];
  const nextIndex = (currentIndex + 1) % usernames.length;
  const nextName = usernames[nextIndex];
  const minutes = (rotateIntervalMs / 60000).toFixed(1).replace(/\.0$/, '');

  console.log(`[${currentName}] Will rotate to ${nextName} in ${minutes} minute(s).`);

  rotateTimer = setTimeout(() => {
    rotateTimer = null;
    if (isShuttingDown) return;

    console.log(`[${currentName}] Rotation time reached. Switching to ${nextName}...`);

    const oldBot = bot;
    bot = null; // Prevent oldBot's 'end' event from triggering a normal reconnect
    currentIndex = nextIndex;

    if (oldBot) {
      try {
        oldBot.quit();
      } catch (_) {
        // Ignore quit errors if already closing
      }
    }

    reconnectTimer = setTimeout(startBot, switchDelayMs);
  }, rotateIntervalMs);
}

function disconnectForSleep(targetBot, durationMs, reason) {
  if (bot !== targetBot || isShuttingDown) return;

  const username = usernames[currentIndex];
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  console.log(`[${username}] ${reason} Temporarily disconnecting for ${seconds}s so players can sleep...`);

  clearTimers();
  bot = null; // Prevent targetBot's 'end' event from triggering a normal reconnect
  pendingSleepQuitBot = targetBot;

  if (autoSleepConfig.announceInChat) {
    try {
      targetBot.chat(`No bed nearby - stepping out for ${seconds}s so you can sleep!`);
    } catch (_) {
      // Ignore chat errors while disconnecting
    }
  }

  const flushDelayMs = autoSleepConfig.announceInChat ? 250 : 0;
  sleepDisconnectTimer = setTimeout(() => {
    sleepDisconnectTimer = null;
    if (pendingSleepQuitBot === targetBot) {
      pendingSleepQuitBot = null;
    }
    if (isShuttingDown) return;

    try {
      targetBot.quit();
    } catch (_) {
      // Ignore quit errors if already closing
    }

    pendingSleepRejoinGreeting = true;
    reconnectTimer = setTimeout(startBot, durationMs);
  }, flushDelayMs);
}

function startBot() {
  if (isShuttingDown) return;
  clearTimers();

  const username = usernames[currentIndex];
  console.log(`Connecting to ${config.host}:${config.port} as ${username} (${currentIndex + 1}/${usernames.length})...`);

  const options = {
    host: config.host,
    port: Number(config.port) || 25565,
    username,
    auth: config.auth || 'offline',
  };

  if (config.version) {
    options.version = config.version;
  }

  const currentBot = mineflayer.createBot(options);
  bot = currentBot;

  attachAutoSleep(currentBot, {
    config: autoSleepConfig,
    username,
    isActiveBot: () => bot === currentBot && !isShuttingDown,
    onTemporaryDisconnect: (durationMs, reason) => disconnectForSleep(currentBot, durationMs, reason),
  });

  currentBot.once('spawn', () => {
    if (bot !== currentBot || isShuttingDown) return;
    const pos = currentBot.entity.position;
    console.log(`[${username}] Spawned at X:${pos.x.toFixed(1)} Y:${pos.y.toFixed(1)} Z:${pos.z.toFixed(1)}`);
    scheduleRotation();

    if (pendingSleepRejoinGreeting) {
      pendingSleepRejoinGreeting = false;
      if (autoSleepConfig.enabled && autoSleepConfig.announceInChat && autoSleepConfig.goodMorningMessage) {
        morningGreetingTimer = setTimeout(() => {
          morningGreetingTimer = null;
          if (bot !== currentBot || isShuttingDown) return;
          if (!(currentBot.time && typeof currentBot.time.timeOfDay === 'number' && isSleepTime(currentBot))) {
            try {
              currentBot.chat(autoSleepConfig.goodMorningMessage);
              console.log(`[${username}] Sent morning greeting after rejoin: ${autoSleepConfig.goodMorningMessage}`);
            } catch (_) {
              // Ignore chat errors on rejoin
            }
          }
        }, 800);
      }
    }
  });

  // Minecraft 26.x servers require client_tick_end (tick_end) after each physics tick
  // to avoid multiplayer.disconnect.invalid_player_movement kicks. Flush any pending
  // tick_end before the next catch-up tick sends its movement packet.
  let pendingTickEnd = false;
  function flushTickEnd() {
    if (!pendingTickEnd) return;
    pendingTickEnd = false;
    if (bot === currentBot && currentBot._client && currentBot._client.state === 'play') {
      try {
        currentBot._client.write('tick_end', {});
      } catch (_) {
        // Ignore if disconnected mid-tick or unsupported protocol
      }
    }
  }

  currentBot.on('physicsTick', () => {
    flushTickEnd();
    pendingTickEnd = true;
    setImmediate(flushTickEnd);
  });

  currentBot.on('chat', (sender, message) => {
    if (bot !== currentBot || sender === currentBot.username) return;
    console.log(`[CHAT] <${sender}> ${message}`);
  });

  currentBot.on('kicked', (reason) => {
    if (bot !== currentBot) return;
    console.warn(`[${username}] Kicked from server:`, reason);
  });

  currentBot.on('error', (err) => {
    if (bot !== currentBot) return;
    console.error(`[${username}] Bot error:`, err.message);
  });

  currentBot.on('end', (reason) => {
    if (bot !== currentBot || isShuttingDown) return;
    clearTimers();
    bot = null;
    console.log(`[${username}] Disconnected (${reason || 'unknown'}). Reconnecting in ${reconnectDelayMs / 1000}s...`);
    reconnectTimer = setTimeout(startBot, reconnectDelayMs);
  });
}

function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\nReceived ${signal}. Shutting down bot...`);
  clearTimers();
  if (pendingSleepQuitBot) {
    const pendingBot = pendingSleepQuitBot;
    pendingSleepQuitBot = null;
    try {
      pendingBot.quit();
    } catch (_) {
      // Ignore quit errors on shutdown
    }
  }
  if (bot) {
    const activeBot = bot;
    bot = null;
    try {
      activeBot.quit();
    } catch (_) {
      // Ignore quit errors on shutdown
    }
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startBot();
