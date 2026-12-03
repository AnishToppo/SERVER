const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = __dirname;
const vaultHandler = require("./api/vault.js");

/* ============================================================================
   1. CANONICAL WEBSITE ARENA WORLD (1040 x 1280 shared coordinate space)
   ============================================================================ */
const WORLD_W = 1040;
const WORLD_H = 1280;
const TICK_HZ = 30;
const BROADCAST_HZ = 20;
const FOOD_TARGET = 58;
const SNAKE_RADIUS = 8;
const BASE_SPEED = 165;       // world units / sec
const BOOST_SPEED = 275;      // world units / sec
const TURN_RATE = 5.4;        // rad / sec
const PATH_SPACING = 6;       // distance between stored spine points
const SPAWN_PROTECTION_MS = 2600;
const RESPAWN_COOLDOWN_MS = 2000;
const MAX_MSGS_PER_SEC = 45;

// Canonical obstacles aligned directly to the 1040px website editorial layout
const OBSTACLES = [
  // Header brand & nav bars (leaving center passable)
  { id: "brand",     kind: "rect", x: 48,  y: 26,   w: 130, h: 32,  label: "ANISH TOPPO" },
  { id: "nav",       kind: "rect", x: 556, y: 25,   w: 438, h: 33,  label: "NAVIGATION" },
  // Hero Portrait Bust (circular sculpture obstacle)
  { id: "portrait",  kind: "circle", cx: 520, cy: 256, r: 124,      label: "PORTRAIT" },
  // Left Manifesto & Right Focus Topics
  { id: "manifesto", kind: "rect", x: 48,  y: 196,  w: 124, h: 98,  label: "MANIFESTO" },
  { id: "topics",    kind: "rect", x: 860, y: 262,  w: 120, h: 132, label: "FOCUS TOPICS" },
  // Hero Name Display Headline + Subtitle
  { id: "headline",  kind: "rect", x: 342, y: 454,  w: 356, h: 98,  label: "HEADLINE" },
  // 4 Link Cards (YOUTUBE, INSTAGRAM, NOTION, RESOURCES)
  { id: "card-yt",   kind: "rect", x: 48,  y: 632,  w: 223, h: 124, label: "YOUTUBE" },
  { id: "card-ig",   kind: "rect", x: 289, y: 632,  w: 223, h: 124, label: "INSTAGRAM" },
  { id: "card-no",   kind: "rect", x: 529, y: 632,  w: 223, h: 124, label: "NOTION" },
  { id: "card-re",   kind: "rect", x: 770, y: 632,  w: 223, h: 124, label: "RESOURCES" },
  // Lower Split: ABOUT.ME Window + NOW Panel
  { id: "about-win", kind: "rect", x: 48,  y: 804,  w: 502, h: 235, label: "ABOUT.ME" },
  { id: "now-panel", kind: "rect", x: 612, y: 804,  w: 380, h: 194, label: "NOW" },
  // Footer Moonlit Mountain Horizon Barrier
  { id: "horizon",   kind: "rect", x: 0,   y: 1142, w: WORLD_W, h: 138, label: "HORIZON" }
];

const PATTERNS = [
  { id: "stipple", color: "#ecebe7", accent: "#ffffff" },
  { id: "silver",  color: "#c8d8e6", accent: "#f4f8ff" },
  { id: "parch",   color: "#e8dcc4", accent: "#fff6e5" },
  { id: "slate",   color: "#d4cef2", accent: "#f2efff" },
  { id: "ash",     color: "#c6dfd2", accent: "#ebfff5" }
];

const players = new Map();   // playerId -> Player
const foods = [];            // { id, x, y, v, kind }
let foodSeq = 1;
let currentLeaderId = null;

function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }

function normalizeAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function hitsObstacle(x, y, pad = SNAKE_RADIUS) {
  if (x < pad + 6 || x > WORLD_W - pad - 6 || y < pad + 6 || y > WORLD_H - pad - 6) {
    return { id: "boundary", label: "ARENA EDGE" };
  }
  for (let i = 0; i < OBSTACLES.length; i++) {
    const o = OBSTACLES[i];
    if (o.kind === "circle") {
      const dx = x - o.cx, dy = y - o.cy;
      if (dx * dx + dy * dy < (o.r + pad) * (o.r + pad)) return o;
    } else {
      if (x > o.x - pad && x < o.x + o.w + pad && y > o.y - pad && y < o.y + o.h + pad) return o;
    }
  }
  return null;
}

function isSpotSafe(x, y, clearance = 48) {
  if (hitsObstacle(x, y, clearance * 0.55)) return false;
  for (const p of players.values()) {
    if (!p.alive) continue;
    const dx = x - p.x, dy = y - p.y;
    if (dx * dx + dy * dy < clearance * clearance * 2.2) return false;
    for (let i = 0; i < p.segments.length; i += 2) {
      const s = p.segments[i];
      const sdx = x - s.x, sdy = y - s.y;
      if (sdx * sdx + sdy * sdy < clearance * clearance) return false;
    }
  }
  return true;
}

function findSafeSpawn() {
  // Try clean open lanes first, then broad random search
  const preferred = [
    [255, 118], [785, 118], [185, 480], [855, 480],
    [160, 588], [880, 588], [580, 895], [240, 1086],
    [520, 1086], [800, 1086]
  ];
  for (let pass = 0; pass < 2; pass++) {
    const list = pass === 0 ? [...preferred].sort(() => Math.random() - 0.5) : [];
    const attempts = pass === 0 ? list.length : 90;
    for (let i = 0; i < attempts; i++) {
      const x = pass === 0 ? list[i][0] : 50 + Math.random() * (WORLD_W - 100);
      const y = pass === 0 ? list[i][1] : 75 + Math.random() * (WORLD_H - 220);
      if (isSpotSafe(x, y, pass === 0 ? 52 : 34)) {
        // Point inward toward center of arena
        const angle = Math.atan2(WORLD_H * 0.45 - y, WORLD_W * 0.5 - x);
        return { x, y, angle };
      }
    }
  }
  return { x: 520, y: 1030, angle: -Math.PI * 0.5 };
}

function spawnFood(x, y, v = 1, kind = 0) {
  if (x != null && y != null) {
    if (!hitsObstacle(x, y, 8)) {
      foods.push({ id: foodSeq++, x: Math.round(x), y: Math.round(y), v, kind });
    }
    return;
  }
  for (let tries = 0; tries < 40; tries++) {
    const fx = 34 + Math.random() * (WORLD_W - 68);
    const fy = 40 + Math.random() * (WORLD_H - 180);
    if (!hitsObstacle(fx, fy, 14)) {
      foods.push({ id: foodSeq++, x: Math.round(fx), y: Math.round(fy), v: 1, kind: Math.random() < 0.22 ? 1 : 0 });
      return;
    }
  }
}

for (let i = 0; i < FOOD_TARGET; i++) spawnFood();

function buildInitialSpine(x, y, angle, segCount) {
  const segs = [];
  for (let i = 0; i < segCount; i++) {
    segs.push({
      x: x - Math.cos(angle) * i * PATH_SPACING,
      y: y - Math.sin(angle) * i * PATH_SPACING
    });
  }
  return segs;
}

function sanitizeNick(raw) {
  const cleaned = String(raw || "")
    .replace(/[^\w\s.\-]/g, "")
    .trim()
    .slice(0, 14)
    .toUpperCase();
  return cleaned || `VISITOR-${Math.floor(100 + Math.random() * 899)}`;
}

/* ============================================================================
   2. ZERO-DEPENDENCY RFC-6455 WEBSOCKET SERVER
   ============================================================================ */
const clients = new Set(); // active WS sockets

function wsEncodeFrame(str) {
  const payload = Buffer.from(str, "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function wsSend(ws, obj) {
  if (!ws || ws.destroyed || ws.closed) return;
  try {
    ws.socket.write(wsEncodeFrame(JSON.stringify(obj)));
  } catch {
    wsClose(ws);
  }
}

function broadcast(obj) {
  if (!clients.size) return;
  const frame = wsEncodeFrame(JSON.stringify(obj));
  for (const ws of clients) {
    if (!ws.destroyed && !ws.closed) {
      try { ws.socket.write(frame); } catch { wsClose(ws); }
    }
  }
}

function wsClose(ws) {
  if (ws.closed) return;
  ws.closed = true;
  clients.delete(ws);
  try { ws.socket.end(); } catch {}

  if (ws.playerId && players.has(ws.playerId)) {
    const p = players.get(ws.playerId);
    players.delete(ws.playerId);
    if (p.joined) {
      broadcast({ type: "event", kind: "leave", text: `${p.nick} LEFT THE ARENA` });
      checkLeaderChange();
    }
  }
}

function parseWsFrames(ws, chunk) {
  ws.buf = Buffer.concat([ws.buf, chunk]);
  while (ws.buf.length >= 2) {
    const b0 = ws.buf[0];
    const b1 = ws.buf[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (ws.buf.length < 4) return;
      payloadLen = ws.buf.readUInt16BE(2);
      offset = 4;
    } else if (payloadLen === 127) {
      if (ws.buf.length < 10) return;
      const big = ws.buf.readBigUInt64BE(2);
      if (big > 65536n) { wsClose(ws); return; }
      payloadLen = Number(big);
      offset = 10;
    }

    if (payloadLen > 65536) { wsClose(ws); return; }
    const maskLen = masked ? 4 : 0;
    if (ws.buf.length < offset + maskLen + payloadLen) return;

    let payload = ws.buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
    if (masked) {
      const mask = ws.buf.subarray(offset, offset + 4);
      const unmasked = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mask[i & 3];
      payload = unmasked;
    }
    ws.buf = ws.buf.subarray(offset + maskLen + payloadLen);

    if (opcode === 0x8) {
      wsClose(ws);
      return;
    }
    if (opcode === 0x9) {
      // Pong
      const pong = Buffer.concat([Buffer.from([0x8a, payload.length]), payload]);
      try { ws.socket.write(pong); } catch {}
      continue;
    }
    if (opcode === 0x1) {
      handleClientMessage(ws, payload.toString("utf8"));
    }
  }
}

/* ============================================================================
   3. GAME LOGIC: JOIN, INPUT, COLLISIONS, ELIMINATION, RESPAWN
   ============================================================================ */
function checkLeaderChange() {
  let top = null;
  for (const p of players.values()) {
    if (!p.joined || !p.alive) continue;
    if (!top || p.score > top.score) top = p;
  }
  const nextId = top ? top.id : null;
  if (nextId && nextId !== currentLeaderId && top.score >= 30) {
    currentLeaderId = nextId;
    broadcast({ type: "event", kind: "leader", text: `NEW LEADER: ${top.nick} (${top.score})` });
  } else if (!nextId) {
    currentLeaderId = null;
  }
}

function eliminatePlayer(victim, killer, reasonText) {
  if (!victim.alive) return;
  victim.alive = false;
  victim.finalScore = victim.score;
  victim.finalLength = victim.targetLen;
  victim.respawnReadyAt = Date.now() + RESPAWN_COOLDOWN_MS;
  victim.boost = false;

  // Drop collectible stipple loot pellets along victim's body
  for (let i = 0; i < victim.segments.length; i += 2) {
    const seg = victim.segments[i];
    spawnFood(seg.x + (Math.random() - 0.5) * 12, seg.y + (Math.random() - 0.5) * 12, 3, 2);
  }

  if (killer && killer.id !== victim.id) {
    killer.kills += 1;
    killer.score += 150;
    killer.targetLen = Math.min(120, killer.targetLen + 5);
    broadcast({
      type: "event",
      kind: "kill",
      text: `${killer.nick} ELIMINATED ${victim.nick} (+150)`
    });
  } else {
    broadcast({
      type: "event",
      kind: "death",
      text: `${victim.nick} ${reasonText}`
    });
  }

  // Send immediate elimination state to victim
  wsSend(victim.ws, {
    type: "eliminated",
    by: killer ? killer.nick : reasonText,
    finalScore: victim.finalScore,
    kills: victim.kills,
    maxLength: victim.finalLength,
    cooldownMs: RESPAWN_COOLDOWN_MS
  });

  victim.score = 0;
  victim.targetLen = 14;
  victim.segments = [];
  checkLeaderChange();
}

function handleClientMessage(ws, raw) {
  const now = Date.now();
  if (now - ws.rateWinStart > 1000) {
    ws.rateWinStart = now;
    ws.rateCount = 0;
  }
  if (++ws.rateCount > MAX_MSGS_PER_SEC) return;

  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  if (!msg || typeof msg.type !== "string") return;

  if (msg.type === "join") {
    let p = players.get(ws.playerId);
    const nick = sanitizeNick(msg.nick);
    const patIdx = PATTERNS.findIndex((pt) => pt.id === msg.pattern);
    const pattern = PATTERNS[patIdx >= 0 ? patIdx : Math.floor(Math.random() * PATTERNS.length)];
    const sp = findSafeSpawn();

    if (!p) {
      p = {
        id: ws.playerId,
        ws,
        joined: true,
        nick,
        pattern: pattern.id,
        color: pattern.color,
        accent: pattern.accent,
        x: sp.x,
        y: sp.y,
        angle: sp.angle,
        targetAngle: sp.angle,
        boost: false,
        alive: true,
        score: 0,
        kills: 0,
        targetLen: 14,
        segments: buildInitialSpine(sp.x, sp.y, sp.angle, 14),
        shieldUntil: now + SPAWN_PROTECTION_MS,
        respawnReadyAt: 0,
        boostDrainAcc: 0
      };
      players.set(p.id, p);
      broadcast({ type: "event", kind: "join", text: `${p.nick} ENTERED THE ARENA` });
    } else {
      const wasJoined = p.joined;
      p.joined = true;
      p.nick = nick;
      p.pattern = pattern.id;
      p.color = pattern.color;
      p.accent = pattern.accent;
      if (!wasJoined) {
        p.kills = 0;
        broadcast({ type: "event", kind: "join", text: `${p.nick} ENTERED THE ARENA` });
      }
      if (!p.alive) {
        p.alive = true;
        p.x = sp.x; p.y = sp.y;
        p.angle = sp.angle; p.targetAngle = sp.angle;
        p.score = 0; p.targetLen = 14;
        p.boost = false;
        p.segments = buildInitialSpine(sp.x, sp.y, sp.angle, 14);
        p.shieldUntil = now + SPAWN_PROTECTION_MS;
      }
    }

    wsSend(ws, {
      type: "joined",
      id: p.id,
      nick: p.nick,
      world: { w: WORLD_W, h: WORLD_H },
      obstacles: OBSTACLES
    });
    return;
  }

  const p = players.get(ws.playerId);
  if (!p || !p.joined) return;

  if (msg.type === "input" && p.alive) {
    if (typeof msg.angle === "number" && Number.isFinite(msg.angle)) {
      p.targetAngle = normalizeAngle(msg.angle);
    }
    p.boost = Boolean(msg.boost) && p.targetLen > 10;
    return;
  }

  if (msg.type === "respawn" && !p.alive) {
    if (now < p.respawnReadyAt) return;
    const sp = findSafeSpawn();
    p.alive = true;
    p.x = sp.x;
    p.y = sp.y;
    p.angle = sp.angle;
    p.targetAngle = sp.angle;
    p.score = 0;
    p.targetLen = 14;
    p.boost = false;
    p.segments = buildInitialSpine(sp.x, sp.y, sp.angle, 14);
    p.shieldUntil = now + SPAWN_PROTECTION_MS;
    broadcast({ type: "event", kind: "respawn", text: `${p.nick} RESPAWNED` });
    wsSend(ws, { type: "respawned", x: p.x, y: p.y, angle: p.angle });
    return;
  }

  if (msg.type === "leave") {
    p.joined = false;
    p.alive = false;
    p.segments = [];
    broadcast({ type: "event", kind: "leave", text: `${p.nick} LEFT THE ARENA` });
    checkLeaderChange();
  }
}

/* ============================================================================
   4. AUTHORITATIVE 30Hz SIMULATION LOOP
   ============================================================================ */
let tickCount = 0;
const DT = 1 / TICK_HZ;

function stepSimulation() {
  const now = Date.now();
  tickCount++;

  // 1) Move snakes & advance spine history
  for (const p of players.values()) {
    if (!p.joined || !p.alive) continue;

    // Smooth angular turn toward targetAngle
    const diff = normalizeAngle(p.targetAngle - p.angle);
    const maxStep = TURN_RATE * DT;
    p.angle = normalizeAngle(p.angle + clamp(diff, -maxStep, maxStep));

    const canBoost = p.boost && p.targetLen > 10;
    const speed = canBoost ? BOOST_SPEED : BASE_SPEED;
    p.x += Math.cos(p.angle) * speed * DT;
    p.y += Math.sin(p.angle) * speed * DT;

    // Boost sheds tiny length & occasionally drops trailing food mote
    if (canBoost) {
      p.boostDrainAcc += DT;
      if (p.boostDrainAcc >= 0.42) {
        p.boostDrainAcc = 0;
        p.targetLen = Math.max(10, p.targetLen - 1);
        p.score = Math.max(0, p.score - 5);
        const tail = p.segments[p.segments.length - 1];
        if (tail) spawnFood(tail.x, tail.y, 1, 0);
      }
    }

    // Maintain equidistant spine segments
    if (!p.segments.length) {
      p.segments.push({ x: p.x, y: p.y });
    } else {
      p.segments[0].x = p.x;
      p.segments[0].y = p.y;
      for (let i = 1; i < p.segments.length; i++) {
        const prev = p.segments[i - 1];
        const curr = p.segments[i];
        const dx = curr.x - prev.x;
        const dy = curr.y - prev.y;
        const d = Math.hypot(dx, dy);
        if (d > PATH_SPACING) {
          const inv = PATH_SPACING / d;
          curr.x = prev.x + dx * inv;
          curr.y = prev.y + dy * inv;
        }
      }
      while (p.segments.length < p.targetLen) {
        const tail = p.segments[p.segments.length - 1];
        p.segments.push({ x: tail.x, y: tail.y });
      }
      while (p.segments.length > p.targetLen) {
        p.segments.pop();
      }
    }
  }

  // 2) Website obstacle collisions & food pickup
  for (const p of players.values()) {
    if (!p.joined || !p.alive) continue;
    const protectedNow = now < p.shieldUntil;

    const obs = hitsObstacle(p.x, p.y, SNAKE_RADIUS * 0.85);
    if (obs) {
      if (protectedNow) {
        // Under spawn protection, slide/bounce gently off edges without dying
        p.angle = normalizeAngle(p.angle + Math.PI * 0.85);
        p.targetAngle = p.angle;
        p.x = clamp(p.x, 30, WORLD_W - 30);
        p.y = clamp(p.y, 70, WORLD_H - 160);
      } else {
        eliminatePlayer(p, null, `HIT ${obs.label}`);
        continue;
      }
    }

    // Consume food pellets
    for (let i = foods.length - 1; i >= 0; i--) {
      const f = foods[i];
      const dx = p.x - f.x, dy = p.y - f.y;
      if (dx * dx + dy * dy < 21 * 21) {
        p.score += f.v * 10;
        p.targetLen = Math.min(120, p.targetLen + (f.v >= 3 ? 2 : 1));
        foods.splice(i, 1);
      }
    }
  }

  while (foods.length < FOOD_TARGET) spawnFood();

  // 3) Authoritative PvP Snake-to-Snake Collisions
  const active = [...players.values()].filter((p) => p.joined && p.alive && now >= p.shieldUntil);
  const eliminatedSet = new Set();

  for (let i = 0; i < active.length; i++) {
    const a = active[i];
    if (eliminatedSet.has(a.id)) continue;

    for (let j = 0; j < active.length; j++) {
      if (i === j) continue;
      const b = active[j];
      if (eliminatedSet.has(b.id)) continue;

      // Head-on clash check
      const hdx = a.x - b.x, hdy = a.y - b.y;
      if (hdx * hdx + hdy * hdy < (SNAKE_RADIUS * 1.9) ** 2) {
        if (a.targetLen >= b.targetLen + 3) {
          eliminatedSet.add(b.id);
          eliminatePlayer(b, a, "");
        } else if (b.targetLen >= a.targetLen + 3) {
          eliminatedSet.add(a.id);
          eliminatePlayer(a, b, "");
          break;
        } else {
          eliminatedSet.add(a.id);
          eliminatedSet.add(b.id);
          eliminatePlayer(a, null, `CLASHED WITH ${b.nick}`);
          eliminatePlayer(b, null, `CLASHED WITH ${a.nick}`);
          break;
        }
      }

      // Head of A vs body segments of B (segments[2..end])
      let hitBody = false;
      for (let s = 2; s < b.segments.length; s++) {
        const seg = b.segments[s];
        const dx = a.x - seg.x, dy = a.y - seg.y;
        if (dx * dx + dy * dy < (SNAKE_RADIUS * 1.7) ** 2) {
          hitBody = true;
          break;
        }
      }
      if (hitBody) {
        eliminatedSet.add(a.id);
        eliminatePlayer(a, b, "");
        break;
      }
    }
  }

  checkLeaderChange();
}

function broadcastSnapshot() {
  if (!clients.size) return;
  const now = Date.now();
  const joinedList = [...players.values()].filter((p) => p.joined);
  const activeSnakes = joinedList
    .filter((p) => p.alive)
    .map((p) => ({
      id: p.id,
      nick: p.nick,
      pattern: p.pattern,
      color: p.color,
      accent: p.accent,
      x: Math.round(p.x * 10) / 10,
      y: Math.round(p.y * 10) / 10,
      angle: Math.round(p.angle * 1000) / 1000,
      boost: p.boost,
      shield: now < p.shieldUntil,
      score: p.score,
      kills: p.kills,
      len: p.targetLen,
      pts: p.segments.map((s) => [Math.round(s.x), Math.round(s.y)])
    }));

  const leaderboard = joinedList
    .slice()
    .sort((a, b) => (b.score - a.score) || (b.kills - a.kills))
    .slice(0, 6)
    .map((p) => ({
      id: p.id,
      nick: p.nick,
      score: p.score,
      kills: p.kills,
      len: p.targetLen,
      alive: p.alive
    }));

  broadcast({
    type: "state",
    t: now,
    online: joinedList.length,
    spectators: Math.max(0, clients.size - joinedList.length),
    snakes: activeSnakes,
    foods: foods.map((f) => [f.id, f.x, f.y, f.v, f.kind]),
    lb: leaderboard
  });
}

setInterval(stepSimulation, Math.round(1000 / TICK_HZ));
setInterval(broadcastSnapshot, Math.round(1000 / BROADCAST_HZ));

/* ============================================================================
   5. HTTP STATIC + /api/vault + WEBSOCKET UPGRADE SERVER
   ============================================================================ */
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml"
};

function wrapExpressLikeRes(res) {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (obj) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(obj));
  };
  return res;
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  if (urlPath === "/api/vault") {
    return vaultHandler(req, wrapExpressLikeRes(res));
  }
  if (urlPath === "/health") {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*"
    });
    return res.end(JSON.stringify({ ok: true, clients: clients.size, active: players.size }));
  }
  if (urlPath === "/favicon.ico") {
    res.writeHead(204);
    return res.end();
  }

  let filePath = urlPath === "/" ? "/index.html" : urlPath;
  const resolved = path.resolve(ROOT_DIR, "." + filePath);
  if (!resolved.startsWith(ROOT_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }

  fs.readFile(resolved, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end("Not found");
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(content);
  });
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key || (req.headers.upgrade || "").toLowerCase() !== "websocket") {
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");

  socket.write([
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "", ""
  ].join("\r\n"));

  const playerId = crypto.randomBytes(6).toString("hex");
  const ws = {
    socket,
    playerId,
    buf: Buffer.alloc(0),
    closed: false,
    destroyed: false,
    rateWinStart: Date.now(),
    rateCount: 0
  };
  clients.add(ws);

  // Send immediate world configuration & current players count
  wsSend(ws, {
    type: "welcome",
    id: playerId,
    world: { w: WORLD_W, h: WORLD_H },
    obstacles: OBSTACLES,
    patterns: PATTERNS,
    online: [...players.values()].filter((p) => p.joined).length
  });

  socket.on("data", (chunk) => parseWsFrames(ws, chunk));
  socket.on("close", () => wsClose(ws));
  socket.on("error", () => wsClose(ws));
});

server.listen(PORT, () => {
  console.log(`Anish Toppo Arena listening on http://localhost:${PORT}`);
});
