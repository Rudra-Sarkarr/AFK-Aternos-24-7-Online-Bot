const { isWithinBedReach, walkToBed } = require('./bedWalker');

function normalizeAutoSleepConfig(config = {}) {
  const rawCommand = String(config.autoSleepCommand || '!sleep').trim().toLowerCase();
  const bedRange = Number(config.autoSleepBedRange);
  const disconnectMs = Number(config.autoSleepDisconnectMs);
  const walkTimeoutMs = Number(config.autoSleepWalkTimeoutMs);

  return {
    enabled: config.autoSleep !== false,
    onNight: Boolean(config.autoSleepOnNight),
    command: rawCommand || '!sleep',
    bedRange: Number.isFinite(bedRange) && bedRange > 0 ? bedRange : 32,
    walkToBed: config.autoSleepWalkToBed !== false,
    walkTimeoutMs: Number.isFinite(walkTimeoutMs) && walkTimeoutMs > 0 ? walkTimeoutMs : 15000,
    disconnectMs: Number.isFinite(disconnectMs) && disconnectMs > 0 ? disconnectMs : 10000,
    announceInChat: config.autoSleepAnnounceInChat !== false,
    goodMorningMessage:
      config.autoSleepGoodMorningMessage === false
        ? ''
        : String(config.autoSleepGoodMorningMessage ?? 'Good morning!').trim(),
    cooldownMs: 3000,
  };
}

function isSleepTime(bot) {
  const thunderstorm = Boolean(bot && bot.isRaining && bot.thunderState > 0);
  const timeOfDay = bot && bot.time ? bot.time.timeOfDay : null;
  const isNight = typeof timeOfDay === 'number' && timeOfDay >= 12541 && timeOfDay <= 23458;
  return thunderstorm || isNight;
}

function extractMessageArg(arg) {
  if (arg == null) return '';
  if (typeof arg === 'string' || typeof arg === 'number') return String(arg);
  if (typeof arg.toString === 'function' && arg.toString !== Object.prototype.toString) {
    return arg.toString();
  }
  if (typeof arg.text === 'string') return arg.text;
  if (typeof arg.value === 'string') return arg.value;
  return '';
}

function parseSleepStatusMessage(jsonMsg, rawText, botUsername) {
  const translate = jsonMsg && typeof jsonMsg.translate === 'string' ? jsonMsg.translate : '';
  if (translate === 'sleep.skipping_night' || translate === 'sleep.not_possible') {
    return false;
  }

  if (translate === 'sleep.players_sleeping') {
    const withArgs = Array.isArray(jsonMsg.with) ? jsonMsg.with : [];
    const sleeping = Number(extractMessageArg(withArgs[0]).trim());
    const required = Number(extractMessageArg(withArgs[1]).trim());
    return Number.isFinite(sleeping) && sleeping > 0 && (!Number.isFinite(required) || sleeping < required);
  }

  const text = String(rawText || '').trim();
  if (!text) return false;

  const fractionMatch = text.match(/\b(\d+)\s*\/\s*(\d+)\s+players?\s+(?:are\s+)?sleeping\b/i);
  if (fractionMatch) {
    const sleeping = Number(fractionMatch[1]);
    const required = Number(fractionMatch[2]);
    return Number.isFinite(sleeping) && Number.isFinite(required) && sleeping > 0 && sleeping < required;
  }

  if (/\b(?:is now sleeping|went to bed|entered a bed)\b/i.test(text)) {
    const lowerText = text.toLowerCase();
    const lowerName = String(botUsername || '').trim().toLowerCase();
    if (lowerText.includes('skipping')) return false;
    if (lowerName && lowerText.includes(lowerName)) return false;
    return true;
  }

  return false;
}

function isSleepCommandMessage(rawText, botUsername, command = '!sleep') {
  const text = String(rawText || '').trim();
  const targetCommand = String(command || '!sleep').trim().toLowerCase();
  if (!text || !targetCommand) return false;

  const match = text.match(/^(.+?)\s*[:>»\]]\s*(.+)$/);
  if (!match) return false;

  const authorPart = match[1].trim().toLowerCase();
  const messagePart = match[2].trim().toLowerCase();
  if (messagePart !== targetCommand) return false;

  const lowerName = String(botUsername || '').trim().toLowerCase();
  if (lowerName) {
    const cleanedAuthor = authorPart.replace(/[<>\[\]()]/g, ' ');
    const tokens = cleanedAuthor.split(/\s+/).filter(Boolean);
    if (tokens.includes(lowerName)) {
      return false;
    }
  }

  return true;
}

function extractActionBarPayload(packet) {
  if (!packet) return { jsonMsg: null, rawText: '' };

  let raw = packet.text !== undefined ? packet.text : packet.message;
  if (raw && typeof raw === 'object' && raw.value !== undefined) {
    raw = raw.value;
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        return extractFromJsonComponent(parsed);
      } catch (_) {
        return { jsonMsg: null, rawText: trimmed };
      }
    }
    return { jsonMsg: null, rawText: trimmed };
  }

  if (raw && typeof raw === 'object') {
    return extractFromJsonComponent(raw);
  }

  return { jsonMsg: null, rawText: '' };
}

function extractFromJsonComponent(component) {
  if (typeof component === 'string') {
    return { jsonMsg: null, rawText: component };
  }
  if (!component || typeof component !== 'object') {
    return { jsonMsg: null, rawText: '' };
  }

  const parts = [];
  if (typeof component.text === 'string') parts.push(component.text);
  if (Array.isArray(component.extra)) {
    for (const item of component.extra) {
      parts.push(extractFromJsonComponent(item).rawText);
    }
  }

  return {
    jsonMsg: component,
    rawText: parts.join('').trim(),
  };
}

function getBedHeadKey(bedBlock, metadata) {
  const pos = bedBlock.position;
  if (!metadata || metadata.part || !metadata.headOffset) {
    return `${pos.x},${pos.y},${pos.z}`;
  }
  const head = pos.plus(metadata.headOffset);
  return `${head.x},${head.y},${head.z}`;
}

async function trySleepInNearbyBed(bot, configOrRange, { username = 'Bot', isActiveBot = () => true } = {}) {
  const cfg =
    typeof configOrRange === 'number'
      ? { bedRange: configOrRange, walkToBed: false, walkTimeoutMs: 15000 }
      : {
          bedRange: configOrRange?.bedRange || 32,
          walkToBed: configOrRange?.walkToBed !== false,
          walkTimeoutMs: configOrRange?.walkTimeoutMs || 15000,
        };

  if (typeof bot.findBlocks !== 'function' || typeof bot.isABed !== 'function' || typeof bot.sleep !== 'function') {
    return { slept: false, reason: 'sleep API unavailable', notSleepTime: false };
  }

  const positions = bot.findBlocks({
    matching: (block) => Boolean(block && bot.isABed(block)),
    maxDistance: cfg.bedRange,
    count: 64,
  });

  if (!Array.isArray(positions) || positions.length === 0) {
    return { slept: false, reason: 'no bed found nearby', notSleepTime: false };
  }

  const seenBeds = new Set();
  let lastError = 'no usable bed found nearby';
  let notSleepTime = false;

  for (const pos of positions) {
    if (!isActiveBot()) {
      return { slept: false, reason: 'bot stopped', notSleepTime: false };
    }

    let bedBlock = typeof bot.blockAt === 'function' ? bot.blockAt(pos) : null;
    if (!bedBlock || !bot.isABed(bedBlock)) continue;

    let metadata = null;
    if (typeof bot.parseBedMetadata === 'function') {
      try {
        metadata = bot.parseBedMetadata(bedBlock);
      } catch (_) {
        metadata = null;
      }
    }

    const bedKey = getBedHeadKey(bedBlock, metadata);
    if (seenBeds.has(bedKey)) continue;
    seenBeds.add(bedKey);

    if (metadata && metadata.occupied) {
      lastError = 'nearby bed is occupied';
      continue;
    }

    let walkedToBed = false;
    if (!isWithinBedReach(bot, bedBlock)) {
      if (!cfg.walkToBed) {
        lastError = 'the bed is too far';
        continue;
      }

      console.log(`[${username}] Walking to nearest bed at X:${pos.x} Y:${pos.y} Z:${pos.z}...`);
      const walkResult = await walkToBed(bot, bedBlock, {
        isActiveBot,
        timeoutMs: cfg.walkTimeoutMs,
      });
      walkedToBed = walkResult.walked;

      if (!isActiveBot()) {
        return { slept: false, reason: 'bot stopped', notSleepTime: false };
      }

      if (!walkResult.reached) {
        lastError = walkResult.reason || 'could not reach bed';
        continue;
      }

      bedBlock = typeof bot.blockAt === 'function' ? bot.blockAt(pos) : bedBlock;
      if (!bedBlock || !bot.isABed(bedBlock)) {
        lastError = 'bed was removed';
        continue;
      }
      if (typeof bot.parseBedMetadata === 'function') {
        try {
          const freshMeta = bot.parseBedMetadata(bedBlock);
          if (freshMeta && freshMeta.occupied) {
            lastError = 'nearby bed is occupied';
            continue;
          }
        } catch (_) {
          // Ignore metadata re-check errors
        }
      }
    }

    const attemptSleep = async () => {
      await bot.sleep(bedBlock);
      if (bot.isSleeping) {
        return { slept: true, position: bedBlock.position, walked: walkedToBed };
      }
      return null;
    };

    try {
      const slept = await attemptSleep();
      if (slept) return slept;
      lastError = 'bot did not enter bed';
    } catch (err) {
      const msg = err && err.message ? err.message : 'failed to sleep';
      lastError = msg;
      const lowerMsg = msg.toLowerCase();
      if (lowerMsg.includes('not night')) {
        notSleepTime = true;
        break;
      }

      if (!walkedToBed && cfg.walkToBed && (lowerMsg.includes('too far') || lowerMsg.includes('cant click'))) {
        console.log(`[${username}] Walking closer to bed at X:${pos.x} Y:${pos.y} Z:${pos.z}...`);
        const walkResult = await walkToBed(bot, bedBlock, {
          isActiveBot,
          timeoutMs: cfg.walkTimeoutMs,
        });
        walkedToBed = walkResult.walked;
        if (!isActiveBot()) {
          return { slept: false, reason: 'bot stopped', notSleepTime: false };
        }
        if (walkResult.reached) {
          try {
            const sleptRetry = await attemptSleep();
            if (sleptRetry) return sleptRetry;
            lastError = 'bot did not enter bed';
          } catch (retryErr) {
            const retryMsg = retryErr && retryErr.message ? retryErr.message : 'failed to sleep';
            lastError = retryMsg;
            if (retryMsg.toLowerCase().includes('not night')) {
              notSleepTime = true;
              break;
            }
          }
        } else {
          lastError = walkResult.reason || lastError;
        }
      }
    }
  }

  return { slept: false, reason: lastError, notSleepTime };
}

function attachAutoSleep(bot, { config, username, isActiveBot, onTemporaryDisconnect }) {
  if (!config || !config.enabled) return;

  let sleepActionInProgress = false;
  let lastTriggerAt = 0;
  let lastPassiveCheckAt = 0;
  let wakeGreetingTimer = null;

  function safeChat(message) {
    if (!config.announceInChat || typeof bot.chat !== 'function') return;
    try {
      bot.chat(message);
    } catch (_) {
      // Ignore chat send failures
    }
  }

  async function handleSleepRequest(reason, { isCommand = false, allowDisconnect = true } = {}) {
    if (!isActiveBot() || bot.isSleeping || sleepActionInProgress) return;

    const now = Date.now();
    if (now - lastTriggerAt < config.cooldownMs) return;
    lastTriggerAt = now;

    if (isCommand && bot.time && typeof bot.time.timeOfDay === 'number' && !isSleepTime(bot)) {
      console.log(`[${username}] Ignoring ${config.command}: it is not night or a thunderstorm.`);
      safeChat("It's not night or a thunderstorm right now.");
      return;
    }

    sleepActionInProgress = true;

    try {
      const result = await trySleepInNearbyBed(bot, config, { username, isActiveBot });

      if (!isActiveBot()) return;

      if (bot.isSleeping || result.slept) {
        const pos = result.position;
        if (pos) {
          console.log(`[${username}] Sleeping in nearby bed at X:${pos.x} Y:${pos.y} Z:${pos.z} (${reason}).`);
        } else {
          console.log(`[${username}] Sleeping in nearby bed (${reason}).`);
        }
        return;
      }

      if (isCommand && result.notSleepTime) {
        console.log(`[${username}] Cannot sleep right now: ${result.reason}.`);
        safeChat("It's not night or a thunderstorm right now.");
        return;
      }

      if (allowDisconnect) {
        onTemporaryDisconnect(
          config.disconnectMs,
          `No usable bed nearby (${result.reason}) while ${reason}.`
        );
      }
    } finally {
      sleepActionInProgress = false;
    }
  }

  bot.on('sleep', () => {
    if (!isActiveBot()) return;
    console.log(`[${username}] Bot is now sleeping.`);
  });

  bot.on('wake', () => {
    if (!isActiveBot()) return;
    console.log(`[${username}] Bot woke up.`);
    if (!config.goodMorningMessage) return;

    if (wakeGreetingTimer) {
      clearTimeout(wakeGreetingTimer);
    }
    wakeGreetingTimer = setTimeout(() => {
      wakeGreetingTimer = null;
      if (!isActiveBot() || bot.isSleeping) return;
      if (!(bot.time && typeof bot.time.timeOfDay === 'number' && isSleepTime(bot))) {
        safeChat(config.goodMorningMessage);
        console.log(`[${username}] Sent morning greeting: ${config.goodMorningMessage}`);
      }
    }, 400);
  });

  if (typeof bot.once === 'function') {
    bot.once('end', () => {
      if (wakeGreetingTimer) {
        clearTimeout(wakeGreetingTimer);
        wakeGreetingTimer = null;
      }
    });
  }

  bot.on('entitySleep', (entity) => {
    if (!isActiveBot()) return;
    if (!entity || entity === bot.entity || entity.type !== 'player') return;
    const playerName = entity.username || 'another player';
    void handleSleepRequest(`player ${playerName} is sleeping`, {
      isCommand: false,
      allowDisconnect: true,
    });
  });

  bot.on('chat', (sender, message) => {
    if (!isActiveBot() || sender === bot.username) return;
    if (String(message || '').trim().toLowerCase() !== config.command) return;
    void handleSleepRequest(`chat command ${config.command} by ${sender}`, {
      isCommand: true,
      allowDisconnect: true,
    });
  });

  bot.on('message', (jsonMsg, position) => {
    if (!isActiveBot()) return;
    const rawText = jsonMsg && typeof jsonMsg.toString === 'function' ? jsonMsg.toString() : String(jsonMsg || '');

    if (position === 'system' || position === 'game_info') {
      if (parseSleepStatusMessage(jsonMsg, rawText, username)) {
        void handleSleepRequest('another player is sleeping', {
          isCommand: false,
          allowDisconnect: true,
        });
        return;
      }
    }

    if (position === 'chat' || position === 'system') {
      if (isSleepCommandMessage(rawText, username, config.command)) {
        void handleSleepRequest(`chat command ${config.command}`, {
          isCommand: true,
          allowDisconnect: true,
        });
      }
    }
  });

  if (bot._client && typeof bot._client.on === 'function') {
    bot._client.on('action_bar', (packet) => {
      if (!isActiveBot()) return;
      const { jsonMsg, rawText } = extractActionBarPayload(packet);
      if (parseSleepStatusMessage(jsonMsg, rawText, username)) {
        void handleSleepRequest('another player is sleeping', {
          isCommand: false,
          allowDisconnect: true,
        });
      }
    });
  }

  if (config.onNight) {
    bot.on('time', () => {
      if (!isActiveBot() || bot.isSleeping) return;
      const now = Date.now();
      if (now - lastPassiveCheckAt < 15000) return;
      if (!isSleepTime(bot)) return;

      lastPassiveCheckAt = now;
      void handleSleepRequest('nighttime', {
        isCommand: false,
        allowDisconnect: false,
      });
    });
  }
}

module.exports = {
  normalizeAutoSleepConfig,
  isSleepTime,
  parseSleepStatusMessage,
  isSleepCommandMessage,
  trySleepInNearbyBed,
  attachAutoSleep,
};
