const { Vec3 } = require('vec3');

const HAZARD_BLOCKS = new Set([
  'lava',
  'flowing_lava',
  'fire',
  'soul_fire',
  'magma_block',
  'cactus',
  'sweet_berry_bush',
  'wither_rose',
  'campfire',
  'soul_campfire',
  'powder_snow',
  'pointed_dripstone',
]);

function isWoodenDoorOrGate(block) {
  if (!block || typeof block.name !== 'string') return false;
  return (block.name.endsWith('_door') && block.name !== 'iron_door') || block.name.endsWith('_fence_gate');
}

function isOpenDoorOrGate(block) {
  if (!block || typeof block.name !== 'string') return false;
  if (
    !block.name.endsWith('_door') &&
    !block.name.endsWith('_fence_gate') &&
    !block.name.endsWith('_trapdoor')
  ) {
    return false;
  }
  if (typeof block.getProperties === 'function') {
    return Boolean(block.getProperties().open);
  }
  return Boolean(block._properties && block._properties.open);
}

function isTallBarrier(block) {
  if (!block || typeof block.name !== 'string') return false;
  if (block.name.endsWith('_fence') || block.name.endsWith('_wall')) return true;
  return block.name.endsWith('_fence_gate') && !isOpenDoorOrGate(block);
}

function isPassableBlock(block, { allowClosedWoodenDoor = false } = {}) {
  if (!block) return false;
  if (HAZARD_BLOCKS.has(block.name)) return false;
  if (block.name === 'water' || block.name === 'flowing_water') return false;

  if (
    block.boundingBox === 'empty' ||
    block.name.endsWith('_carpet') ||
    block.name === 'moss_carpet' ||
    block.name === 'snow' ||
    isOpenDoorOrGate(block)
  ) {
    return true;
  }

  if (allowClosedWoodenDoor && isWoodenDoorOrGate(block)) {
    return true;
  }

  return false;
}

function isSolidGroundBlock(block) {
  if (!block) return false;
  if (HAZARD_BLOCKS.has(block.name)) return false;
  if (block.boundingBox !== 'block') return false;
  if (
    block.name.endsWith('_carpet') ||
    block.name === 'moss_carpet' ||
    isOpenDoorOrGate(block) ||
    isWoodenDoorOrGate(block)
  ) {
    return false;
  }
  return true;
}

function getBedHeadPosition(bot, bedBlock) {
  const pos = bedBlock.position;
  if (typeof bot.parseBedMetadata === 'function') {
    try {
      const meta = bot.parseBedMetadata(bedBlock);
      if (meta && !meta.part && meta.headOffset) {
        return pos.plus(meta.headOffset);
      }
    } catch (_) {
      // Fallback to bedBlock.position
    }
  }
  return pos;
}

function isPosInBedReach(pos, headPos) {
  const dx = Math.abs(pos.x - headPos.x);
  const dy = Math.abs(pos.y - headPos.y);
  const dz = Math.abs(pos.z - headPos.z);
  if (dx > 2 || dz > 2 || dy > 1) return false;
  return Math.hypot(pos.x - headPos.x, pos.y - headPos.y, pos.z - headPos.z) <= 2.6;
}

function isWithinBedReach(bot, bedBlock) {
  if (!bot || !bot.entity || !bot.entity.position || !bedBlock || !bedBlock.position) {
    return false;
  }
  const headPos = getBedHeadPosition(bot, bedBlock);
  const floored = bot.entity.position.floored();
  if (!isPosInBedReach(floored, headPos)) return false;
  return headPos.distanceTo(bot.entity.position) <= 2.9;
}

class MinHeap {
  constructor() {
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  push(item) {
    this.items.push(item);
    this._bubbleUp(this.items.length - 1);
  }

  pop() {
    if (this.items.length === 0) return null;
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0) {
      this.items[0] = last;
      this._sinkDown(0);
    }
    return top;
  }

  _bubbleUp(index) {
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.items[index].f >= this.items[parent].f) break;
      const tmp = this.items[index];
      this.items[index] = this.items[parent];
      this.items[parent] = tmp;
      index = parent;
    }
  }

  _sinkDown(index) {
    const length = this.items.length;
    while (true) {
      const left = index * 2 + 1;
      const right = left + 1;
      let smallest = index;
      if (left < length && this.items[left].f < this.items[smallest].f) smallest = left;
      if (right < length && this.items[right].f < this.items[smallest].f) smallest = right;
      if (smallest === index) break;
      const tmp = this.items[index];
      this.items[index] = this.items[smallest];
      this.items[smallest] = tmp;
      index = smallest;
    }
  }
}

function posKey(x, y, z) {
  return `${x},${y},${z}`;
}

function findPathToBed(bot, bedBlock, { maxIterations = 2500 } = {}) {
  if (!bot || !bot.entity || !bot.entity.position || typeof bot.blockAt !== 'function' || !bedBlock) {
    return null;
  }

  const headPos = getBedHeadPosition(bot, bedBlock);
  const blockAtXYZ = (x, y, z) => bot.blockAt(new Vec3(x, y, z));
  const isBedAt = (block) => Boolean(block && typeof bot.isABed === 'function' && bot.isABed(block));

  const canStandAt = (x, y, z) => {
    const ground = blockAtXYZ(x, y - 1, z);
    const feet = blockAtXYZ(x, y, z);
    const head = blockAtXYZ(x, y + 1, z);
    return (
      isSolidGroundBlock(ground) &&
      isPassableBlock(feet, { allowClosedWoodenDoor: true }) &&
      isPassableBlock(head, { allowClosedWoodenDoor: true })
    );
  };

  let start = bot.entity.position.floored();
  if (!canStandAt(start.x, start.y, start.z)) {
    const above = start.offset(0, 1, 0);
    if (canStandAt(above.x, above.y, above.z)) {
      start = above;
    }
  }

  const startKey = posKey(start.x, start.y, start.z);
  const heuristic = (x, y, z) => Math.hypot(x - headPos.x, y - headPos.y, z - headPos.z);

  const open = new MinHeap();
  const gScore = new Map([[startKey, 0]]);
  const cameFrom = new Map();
  const nodesByKey = new Map([[startKey, start]]);
  const closed = new Set();

  open.push({ x: start.x, y: start.y, z: start.z, key: startKey, g: 0, f: heuristic(start.x, start.y, start.z) });

  const CARDINAL_DIRS = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  const DIAGONAL_DIRS = [
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ];

  const isGoal = (x, y, z) => {
    if (!isPosInBedReach({ x, y, z }, headPos)) return false;
    if (Math.hypot(x - headPos.x, y - headPos.y, z - headPos.z) > 2.5) return false;
    const feet = blockAtXYZ(x, y, z);
    return !isBedAt(feet);
  };

  let iterations = 0;
  while (open.size > 0 && iterations < maxIterations) {
    const current = open.pop();
    if (!current) break;
    if (closed.has(current.key)) continue;
    closed.add(current.key);
    iterations++;

    if (isGoal(current.x, current.y, current.z)) {
      const path = [];
      let cursorKey = current.key;
      while (cursorKey && cursorKey !== startKey) {
        const node = nodesByKey.get(cursorKey);
        if (node) path.push(node);
        cursorKey = cameFrom.get(cursorKey);
      }
      path.reverse();
      return path;
    }

    const pushNeighbor = (nx, ny, nz, stepCost) => {
      const nKey = posKey(nx, ny, nz);
      if (closed.has(nKey)) return;
      const tentativeG = current.g + stepCost;
      const prevG = gScore.get(nKey);
      if (prevG !== undefined && tentativeG >= prevG) return;

      gScore.set(nKey, tentativeG);
      cameFrom.set(nKey, current.key);
      if (!nodesByKey.has(nKey)) {
        nodesByKey.set(nKey, new Vec3(nx, ny, nz));
      }
      open.push({
        x: nx,
        y: ny,
        z: nz,
        key: nKey,
        g: tentativeG,
        f: tentativeG + heuristic(nx, ny, nz),
      });
    };

    for (const [dx, dz] of CARDINAL_DIRS) {
      const nx = current.x + dx;
      const nz = current.z + dz;

      // 1. Flat step
      if (canStandAt(nx, current.y, nz)) {
        const feet = blockAtXYZ(nx, current.y, nz);
        const head = blockAtXYZ(nx, current.y + 1, nz);
        const doorPenalty =
          (isWoodenDoorOrGate(feet) && !isOpenDoorOrGate(feet)) ||
          (isWoodenDoorOrGate(head) && !isOpenDoorOrGate(head))
            ? 0.5
            : 0;
        pushNeighbor(nx, current.y, nz, 1.0 + doorPenalty);
        continue;
      }

      // 2. Step up (+1)
      const currentHeadroom = blockAtXYZ(current.x, current.y + 2, current.z);
      const obstacleBlock = blockAtXYZ(nx, current.y, nz);
      if (
        isPassableBlock(currentHeadroom, { allowClosedWoodenDoor: true }) &&
        !isTallBarrier(obstacleBlock) &&
        canStandAt(nx, current.y + 1, nz)
      ) {
        pushNeighbor(nx, current.y + 1, nz, 1.5);
        continue;
      }

      // 3. Drop down (-1..-3)
      const topHead = blockAtXYZ(nx, current.y + 1, nz);
      const topFeet = blockAtXYZ(nx, current.y, nz);
      if (
        isPassableBlock(topHead, { allowClosedWoodenDoor: true }) &&
        isPassableBlock(topFeet, { allowClosedWoodenDoor: true })
      ) {
        let clear = true;
        for (let d = 1; d <= 3; d++) {
          const dropY = current.y - d;
          const midBlock = blockAtXYZ(nx, dropY, nz);
          if (!isPassableBlock(midBlock, { allowClosedWoodenDoor: true })) {
            clear = false;
            break;
          }
          if (clear && canStandAt(nx, dropY, nz)) {
            pushNeighbor(nx, dropY, nz, 1.0 + 0.3 * d);
            break;
          }
        }
      }
    }

    // 4. Diagonal flat step (no corner clipping)
    for (const [dx, dz] of DIAGONAL_DIRS) {
      const nx = current.x + dx;
      const nz = current.z + dz;
      if (!canStandAt(nx, current.y, nz)) continue;

      const side1Feet = blockAtXYZ(current.x + dx, current.y, current.z);
      const side1Head = blockAtXYZ(current.x + dx, current.y + 1, current.z);
      const side2Feet = blockAtXYZ(current.x, current.y, current.z + dz);
      const side2Head = blockAtXYZ(current.x, current.y + 1, current.z + dz);

      if (
        isPassableBlock(side1Feet, { allowClosedWoodenDoor: true }) &&
        isPassableBlock(side1Head, { allowClosedWoodenDoor: true }) &&
        isPassableBlock(side2Feet, { allowClosedWoodenDoor: true }) &&
        isPassableBlock(side2Head, { allowClosedWoodenDoor: true })
      ) {
        pushNeighbor(nx, current.y, nz, Math.SQRT2);
      }
    }
  }

  return null;
}

async function walkToBed(
  bot,
  bedBlock,
  { isActiveBot = () => true, timeoutMs = 15000, maxIterations = 2500 } = {}
) {
  if (isWithinBedReach(bot, bedBlock)) {
    return { reached: true, walked: false, steps: 0 };
  }

  const path = findPathToBed(bot, bedBlock, { maxIterations });
  if (!path) {
    return { reached: false, walked: false, reason: 'no walkable path to bed' };
  }

  if (path.length === 0) {
    return { reached: true, walked: false, steps: 0 };
  }

  return new Promise((resolve) => {
    let settled = false;
    let wpIndex = 0;
    let lastProgressTime = Date.now();
    let lastProgressPos = bot.entity.position.clone();
    let lastDoorClickTime = 0;

    let timeoutHandle = null;
    let fallbackInterval = null;

    const cleanup = () => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (fallbackInterval) {
        clearInterval(fallbackInterval);
        fallbackInterval = null;
      }
      if (typeof bot.removeListener === 'function') {
        bot.removeListener('physicsTick', onTick);
      }
      if (typeof bot.clearControlStates === 'function') {
        try {
          bot.clearControlStates();
        } catch (_) {
          // Ignore cleanup errors
        }
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const tryOpenDoorNearWaypoint = (wp, now) => {
      if (typeof bot.blockAt !== 'function' || typeof bot.activateBlock !== 'function') return;
      if (now - lastDoorClickTime < 600) return;

      const candidates = [bot.blockAt(wp), bot.blockAt(wp.offset(0, 1, 0))];
      for (const blk of candidates) {
        if (blk && isWoodenDoorOrGate(blk) && !isOpenDoorOrGate(blk)) {
          lastDoorClickTime = now;
          try {
            Promise.resolve(bot.activateBlock(blk)).catch(() => {});
          } catch (_) {
            // Ignore block activation errors
          }
          break;
        }
      }
    };

    const onTick = () => {
      if (settled) return;
      if (!isActiveBot()) {
        finish({ reached: false, walked: true, reason: 'bot stopped' });
        return;
      }
      if (bot.isSleeping) {
        finish({ reached: true, walked: true, steps: path.length });
        return;
      }

      const pos = bot.entity && bot.entity.position;
      if (!pos) {
        finish({ reached: false, walked: true, reason: 'entity position unavailable' });
        return;
      }

      if (isWithinBedReach(bot, bedBlock) && bot.entity.onGround) {
        finish({ reached: true, walked: true, steps: path.length });
        return;
      }

      while (wpIndex < path.length) {
        const wp = path[wpIndex];
        const horizDist = Math.hypot(pos.x - (wp.x + 0.5), pos.z - (wp.z + 0.5));
        const vertDist = Math.abs(pos.y - wp.y);
        if (horizDist < 0.45 && vertDist < 0.75) {
          wpIndex++;
          lastProgressTime = Date.now();
          lastProgressPos = pos.clone();
        } else {
          break;
        }
      }

      if (wpIndex >= path.length) {
        finish({
          reached: isWithinBedReach(bot, bedBlock),
          walked: true,
          steps: path.length,
          reason: isWithinBedReach(bot, bedBlock) ? undefined : 'bed still out of reach',
        });
        return;
      }

      const now = Date.now();
      const movedDist = Math.hypot(pos.x - lastProgressPos.x, pos.z - lastProgressPos.z);
      if (movedDist >= 0.15 || Math.abs(pos.y - lastProgressPos.y) >= 0.4) {
        lastProgressPos = pos.clone();
        lastProgressTime = now;
      } else if (now - lastProgressTime > 2500) {
        finish({ reached: false, walked: true, reason: 'stuck while walking to bed' });
        return;
      }

      const wp = path[wpIndex];
      tryOpenDoorNearWaypoint(wp, now);

      const targetX = wp.x + 0.5;
      const targetZ = wp.z + 0.5;
      const yaw = Math.atan2(-(targetX - pos.x), -(targetZ - pos.z));
      if (typeof bot.look === 'function' && Math.abs(yaw - (bot.entity.yaw || 0)) > 0.05) {
        try {
          Promise.resolve(bot.look(yaw, 0, true)).catch(() => {});
        } catch (_) {
          // Ignore look errors
        }
      }

      const shouldJump = wp.y > pos.y + 0.2 || now - lastProgressTime > 400;
      if (typeof bot.setControlState === 'function') {
        bot.setControlState('forward', true);
        bot.setControlState('jump', shouldJump);
      }
    };

    timeoutHandle = setTimeout(() => {
      finish({ reached: false, walked: true, reason: 'timed out walking to bed' });
    }, timeoutMs);

    fallbackInterval = setInterval(onTick, 50);
    if (typeof bot.on === 'function') {
      bot.on('physicsTick', onTick);
    }
    onTick();
  });
}

module.exports = {
  isPassableBlock,
  isSolidGroundBlock,
  getBedHeadPosition,
  isWithinBedReach,
  findPathToBed,
  walkToBed,
};
