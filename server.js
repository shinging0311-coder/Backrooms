// Backrooms 網頁連線版伺服器 — 零依賴 Node.js（不用 npm install）
// 同一個程式同時提供網頁與 WebSocket 連線（/ws）
// 支援兩種檔案結構：public/index.html + public/sprites/*.png，
// 或全部平放在根目錄（index.html、entity.png、menu-bg.jpg、player.png 與 server.js 同層，
// index 內的 sprites/menu-bg.jpg 會自動對應到根目錄的 menu-bg.jpg）
// 本機： node server.js   → http://localhost:3000
// 部署： Render / Railway 等平台直接跑 npm start，PORT 由平台提供
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, "public");
const MIME = { ".html": "text/html; charset=utf-8", ".jpg": "image/jpeg", ".png": "image/png",
  ".js": "text/javascript", ".css": "text/css", ".wav": "audio/wav", ".ico": "image/x-icon" };

// 只提供網頁與圖片等靜態檔，不外露 server.js / package.json 等伺服器檔案
const SERVE_EXT = new Set([".html", ".jpg", ".jpeg", ".png", ".css", ".wav", ".ico"]);
function resolveStatic(urlPath) {
  const base = path.basename(urlPath);
  const candidates = [
    path.join(PUBLIC, urlPath),                 // public/ 結構
    path.join(__dirname, urlPath),              // 根目錄平放
    path.join(__dirname, base),                 // sprites/menu-bg.jpg -> 根目錄 menu-bg.jpg
    path.join(PUBLIC, base),
    path.join(PUBLIC, "sprites", base),         // /menu-bg.jpg -> public/sprites/menu-bg.jpg
  ];
  for (const c of candidates) {
    const file = path.normalize(c);
    if (!file.startsWith(__dirname)) continue;  // 防目錄穿越
    if (!SERVE_EXT.has(path.extname(file).toLowerCase())) continue;
    try { if (fs.statSync(file).isFile()) return file; } catch (e) {}
  }
  return null;
}

// ---------- leaderboard: two boards only (打鬼次數 / 抓人次數), top 5 each ----------
// Counted by player name. Saved to leaderboard.json next to server.js so it
// survives restarts on the same disk (a redeploy on an ephemeral host resets it).
const LB_FILE = process.env.LEADERBOARD_FILE || path.join(__dirname, "leaderboard.json");
let leaderboard = { ghostHits: {}, catches: {} };
try {
  const saved = JSON.parse(fs.readFileSync(LB_FILE, "utf8"));
  if (saved && typeof saved === "object") {
    if (saved.ghostHits && typeof saved.ghostHits === "object") leaderboard.ghostHits = saved.ghostHits;
    if (saved.catches && typeof saved.catches === "object") leaderboard.catches = saved.catches;
  }
} catch (e) {}
let lbSaveTimer = null;
function saveLeaderboard() {
  if (lbSaveTimer) return;
  lbSaveTimer = setTimeout(() => {
    lbSaveTimer = null;
    try { fs.writeFileSync(LB_FILE, JSON.stringify(leaderboard)); } catch (e) {}
  }, 250);
}
function addScore(type, name) {
  if (type !== "ghostHits" && type !== "catches") return false;
  const n = String(name || "").trim().slice(0, 16);
  if (!n) return false;
  leaderboard[type][n] = (leaderboard[type][n] || 0) + 1;
  saveLeaderboard();
  return true;
}
function top5(board) {
  return Object.entries(board)
    .filter(([, c]) => Number.isFinite(c) && c > 0)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 5);
}
function leaderboardJson() {
  return { ghostHits: top5(leaderboard.ghostHits), catches: top5(leaderboard.catches) };
}

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  if (urlPath === "/health") { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end("ok"); }
  if (urlPath === "/leaderboard" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(leaderboardJson()));
  }
  if (urlPath === "/leaderboard/score" && req.method === "POST") {
    // solo mode has no room socket, so the client reports its ghost hits here
    let body = "";
    req.on("data", chunk => { body += chunk; if (body.length > 4096) req.destroy(); });
    req.on("end", () => {
      let ok = false;
      try { const m = JSON.parse(body || "{}"); ok = addScore(m.type, m.name); } catch (e) {}
      res.writeHead(ok ? 200 : 400, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(ok ? leaderboardJson() : { error: "bad score" }));
    });
    return;
  }
  if (urlPath === "/") urlPath = "/index.html";
  const file = resolveStatic(urlPath);
  if (!file) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("找不到檔案"); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("找不到檔案"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache" });
    res.end(data);
  });
});

// ---------- minimal WebSocket (RFC6455) ----------
function wsAccept(key) {
  return crypto.createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
}
function wsSend(socket, text) {
  if (socket.destroyed) return;
  const payload = Buffer.from(text, "utf8");
  let header;
  if (payload.length < 126) { header = Buffer.from([0x81, payload.length]); }
  else if (payload.length < 65536) {
    header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  try { socket.write(Buffer.concat([header, payload])); } catch (e) {}
}
function wsSendFrame(socket, opcode, payload) {
  if (socket.destroyed) return;
  const header = Buffer.from([0x80 | opcode, payload.length]);
  try { socket.write(Buffer.concat([header, payload])); } catch (e) {}
}

// ---------- rooms ----------
const rooms = new Map(); // code -> room
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 去掉易混淆字元
function newCode() {
  let code;
  do { code = Array.from({ length: 5 }, () => CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0]).join(""); }
  while (rooms.has(code));
  return code;
}
function rosterOf(room) {
  return { t: "roster", public: !!room.public, started: room.started, gameMode: room.gameMode || "normal", ghostId: room.ghostId ?? null, mazeLevel: room.mazeLevel || "mid", infectMode: room.infectMode !== false,
    players: [...room.players.entries()].map(([id, p]) =>
      ({ id, name: p.name, x: p.x, y: p.y, a: p.a, outfit: p.outfit || null, escaped: !!p.escaped, done: !!p.done, light: p.light !== false, sk: p.sk || 0, gun: !!p.gun })) };
}
function broadcast(room, obj, exceptId) {
  const text = JSON.stringify(obj);
  for (const [id, p] of room.players) if (id !== exceptId) wsSend(p.socket, text);
}
function sendTo(player, obj) { wsSend(player.socket, JSON.stringify(obj)); }

const PUBLIC_MAX = 8;          // 公開配對一房最多 8 人，滿 2 人後房主按開始按鈕手動開始
function startRoom(room, exceptId) {
  if (room.started) return;
  if (room.matchTimer) { clearTimeout(room.matchTimer); room.matchTimer = null; }
  if (room.gameMode === "ghost") {
    if (!room.players.has(room.ghostId)) room.ghostId = room.hostId;
    if (room.players.has(room.ghostId)) room.players.get(room.ghostId).escaped = true;
  }
  room.started = true; room.startAt = Date.now(); room.catchSeen = new Map();
  broadcast(room, { t: "start", gameMode: room.gameMode, ghostId: room.ghostId, mazeLevel: room.mazeLevel, infectMode: room.infectMode }, exceptId);
}
function schedulePublicStart(room) {
  // 公開配對不再自動開始：滿 2 人後房主畫面出現開始按鈕，由房主手動開始（最多 8 人）
  if (!room.public || room.started) return;
  if (room.matchTimer) { clearTimeout(room.matchTimer); room.matchTimer = null; }
  broadcast(room, { t: room.players.size >= 2 ? "matchReady" : "matchWaiting", players: room.players.size, max: PUBLIC_MAX });
}
function makeRoom(isPublic) {
  const code = newCode();
  const room = { code, seed: (Math.random() * 1e9) | 0, started: false, public: !!isPublic, matchTimer: null,
    players: new Map(), nextId: 1, hostId: 0, taken: new Set(), gunsTaken: new Set(), entity: null, winner: null, gameMode: "normal", ghostId: null, mazeLevel: "mid", infectMode: true, catchSeen: new Map() };
  rooms.set(code, room);
  return room;
}
function addPlayer(conn, room, m, isHost) {
  const id = isHost ? 0 : room.nextId++;
  conn.room = room; conn.id = id;
  const player = { socket: conn.socket, name: String(m.name || (isHost ? "房主" : "玩家")).slice(0, 16),
    outfit: m.outfit || null, x: 2.55, y: 2.55, a: 0.6, escaped: false, done: false, light: true, sk: 0 };
  room.players.set(id, player);
  sendTo(player, { t: "welcome", id, seed: room.seed, started: room.started, code: room.code, public: !!room.public, host: isHost, gameMode: room.gameMode, ghostId: room.ghostId, mazeLevel: room.mazeLevel, infectMode: room.infectMode });
  sendTo(player, rosterOf(room));
  for (const item of room.taken) sendTo(player, { t: "pickup", item });
  for (const gun of room.gunsTaken) sendTo(player, { t: "gunPickup", gun });
  if (room.entity) sendTo(player, { t: "ent", x: room.entity.x, y: room.entity.y });
  if (!isHost) broadcast(room, { t: "hello", id, name: player.name, outfit: player.outfit }, id);
  return player;
}

function leaveRoom(conn) {
  const room = conn.room; if (!room) return;
  room.players.delete(conn.id);
  broadcast(room, { t: "leave", id: conn.id });
  if (room.players.size === 0) { if (room.matchTimer) clearTimeout(room.matchTimer); rooms.delete(room.code); }
  else if (room.started && [...room.players.values()].every(p => p.escaped || p.done)) {
    broadcast(room, { t: "allwin", time: Math.round((Date.now() - (room.startAt || Date.now())) / 1000) });
  }
  else if (conn.id === room.hostId) { // 房主離開：換下一個玩家當房主（負責實體）
    room.hostId = Math.min(...room.players.keys());
    const np = room.players.get(room.hostId);
    if (np) sendTo(np, { t: "promote" });
  }
  conn.room = null;
  if (room.public && !room.started && room.players.size > 0) schedulePublicStart(room);
}

function handleMessage(conn, m) {
  if (!m || typeof m.t !== "string") return;
  if (m.t === "create") {
    if (conn.room) return;
    const room = makeRoom(false);
    addPlayer(conn, room, m, true);
    console.log("room created", room.code);
    return;
  }
  if (m.t === "publicMatch") {
    if (conn.room) return;
    // 找還沒開始、未滿的公開房（人多的優先，湊房比較快）；沒有就開新公開房等陌生人
    let room = null;
    for (const r of rooms.values())
      if (r.public && !r.started && r.players.size > 0 && r.players.size < PUBLIC_MAX &&
          (!room || r.players.size > room.players.size)) room = r;
    if (room) {
      addPlayer(conn, room, m, false);
      broadcast(room, rosterOf(room), conn.id);
      console.log("public match join", room.code, "players", room.players.size);
    } else {
      room = makeRoom(true);
      addPlayer(conn, room, m, true);
      console.log("public room created", room.code);
    }
    schedulePublicStart(room);
    return;
  }
  if (m.t === "joinRoom") {
    if (conn.room) return;
    const code = String(m.code || "").trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return wsSend(conn.socket, JSON.stringify({ t: "error", msg: "找不到這個房間代碼，確認代碼打對、房主還在房間裡" }));
    if (room.players.size >= 8) return wsSend(conn.socket, JSON.stringify({ t: "error", msg: "房間滿了（最多 8 人）" }));
    const player = addPlayer(conn, room, m, false);
    console.log("join", code, "id", conn.id, "players", room.players.size);
    if (room.public) schedulePublicStart(room);
    return;
  }
  const room = conn.room; if (!room) return;
  const me = room.players.get(conn.id); if (!me) return;
  switch (m.t) {
    case "hello":
      me.name = String(m.name || me.name).slice(0, 16);
      if (m.outfit) me.outfit = m.outfit;
      broadcast(room, { t: "hello", id: conn.id, name: me.name, outfit: me.outfit }, conn.id);
      break;
    case "pos":
      me.x = +m.x || 0; me.y = +m.y || 0; me.a = +m.a || 0;
      if (m.e) me.escaped = true;
      if (m.d) me.done = true;
      if (m.lt !== undefined) me.light = !!m.lt; // flashlight on/off: ghosts hide light-off humans on minimap
      if (Number.isInteger(m.sk)) me.sk = m.sk & 7; // ghost skill state: 1 puddle, 2 phase, 4 dash
      me.gun = !!m.gn; // holding a gun: others see the gun pose
      broadcast(room, { t: "pos", id: conn.id, x: me.x, y: me.y, a: me.a, e: me.escaped ? 1 : 0, d: me.done ? 1 : 0, pr: m.pr ? 1 : 0, tp: m.tp ? 1 : 0, lt: me.light === false ? 0 : 1, sk: me.sk || 0, gn: me.gun ? 1 : 0 }, conn.id); // tp: teleport snap (caught / shot), do not slide
      break;
    case "modeSel":
      if (conn.id === room.hostId && !room.started) {
        room.gameMode = m.gameMode === "ghost" ? "ghost" : "normal";
        room.ghostId = Number.isInteger(m.ghostId) ? m.ghostId : null;
        if (["low","mid","high"].includes(m.mazeLevel)) room.mazeLevel = m.mazeLevel;
        if (typeof m.infectMode === "boolean") room.infectMode = m.infectMode;
        broadcast(room, { t: "modeSel", gameMode: room.gameMode, ghostId: room.ghostId, mazeLevel: room.mazeLevel, infectMode: room.infectMode }, conn.id);
      }
      break;
    case "start":
      if (conn.id === room.hostId && !room.started && (!room.public || room.players.size >= 2)) {
        if (m.gameMode) room.gameMode = m.gameMode === "ghost" ? "ghost" : "normal";
        if (Number.isInteger(m.ghostId)) room.ghostId = m.ghostId;
        if (["low","mid","high"].includes(m.mazeLevel)) room.mazeLevel = m.mazeLevel;
        if (typeof m.infectMode === "boolean") room.infectMode = m.infectMode;
        startRoom(room, conn.id); // 房主自己在本機開始，其他人收到 start
      }
      break;
    case "skill":
      // ghost skill event (dash/puddle/roar/phase/teleport): only entity hunters may use skills
      if ((me.escaped || conn.id === room.ghostId) && Number.isInteger(m.kind) && m.kind >= 0 && m.kind <= 4)
        broadcast(room, { t: "skill", id: conn.id, kind: m.kind, x: +m.x || 0, y: +m.y || 0 }, conn.id);
      break;
    case "ent":
      if (conn.id === room.hostId) {
        room.entity = { x: +m.x || 0, y: +m.y || 0 };
        broadcast(room, { t: "ent", x: room.entity.x, y: room.entity.y }, conn.id);
      }
      break;
    case "pickup":
      if (Number.isInteger(m.item) && !room.taken.has(m.item)) {
        room.taken.add(m.item);
        broadcast(room, { t: "pickup", item: m.item }, conn.id);
      }
      break;
    case "gunPickup":
      if (Number.isInteger(m.gun) && !room.gunsTaken.has(m.gun)) {
        room.gunsTaken.add(m.gun);
        broadcast(room, { t: "gunPickup", gun: m.gun }, conn.id);
      }
      break;
    case "shot":
      // runner shot a ghost/entity player: target teleports farthest from shooter
      if (!me.escaped && room.players.has(m.id) && (room.players.get(m.id).escaped || m.id === room.ghostId)) {
        addScore("ghostHits", me.name); // 排行榜：打鬼次數
        broadcast(room, { t: "shot", id: m.id, x: +m.x || 0, y: +m.y || 0,
          byName: String(m.byName || "玩家").slice(0, 24) }, conn.id);
      }
      break;
    case "shootEnt":
      // runner shot the AI entity: host teleports it farthest from the shooter
      if (!me.escaped) {
        addScore("ghostHits", me.name); // 排行榜：打鬼次數（打中 AI 實體也算）
        broadcast(room, { t: "shootEnt", x: +m.x || 0, y: +m.y || 0,
          byName: String(m.byName || "玩家").slice(0, 24) }, conn.id);
      }
      break;
    case "catch":
      // host (AI entity), the ghost, an escaped hunter, or the victim's own touch detection may report a catch.
      // Victim self-report (id === sender, credit) is relayed so the ghost still gets the catch count.
      if (conn.id === room.hostId || me.escaped || conn.id === room.ghostId || m.id === conn.id) {
        // 排行榜：抓人次數。鬼本人與被害者端都可能回報同一次抓人，用 3 秒窗口去重；
        // AI 實體抓人不算（抓人者必須是鬼／已變實體的玩家）。
        const byId = Number.isInteger(m.by) ? m.by : conn.id;
        const catcher = room.players.get(byId), victim = room.players.get(m.id);
        if (catcher && victim && byId !== m.id && (catcher.escaped || byId === room.ghostId) && !victim.escaped && !victim.done) {
          const key = byId + ":" + m.id, now = Date.now();
          if (!room.catchSeen) room.catchSeen = new Map();
          if (now - (room.catchSeen.get(key) || 0) > 3000) {
            room.catchSeen.set(key, now);
            addScore("catches", catcher.name);
          }
        }
        broadcast(room, { t: "catch", id: m.id, by: byId,
          byName: String(m.byName || "實體").slice(0, 24),
          victimName: String(m.victimName || "").slice(0, 24), credit: m.credit ? 1 : 0 }, conn.id);
      }
      break;
    case "escaped": {
      // infection: ghost mode + infectMode + >2 players -> escapee becomes a ghost; otherwise done (not a hunter)
      if (m.done) me.done = true; else me.escaped = true;
      broadcast(room, { t: "escaped", id: conn.id, name: me.name, time: m.time, done: me.done ? 1 : 0 }, conn.id);
      if ([...room.players.values()].every(p => p.escaped || p.done))
        broadcast(room, { t: "allwin", time: Math.round((Date.now() - (room.startAt || Date.now())) / 1000) });
      break;
    }
    case "allwin":
      if ([...room.players.values()].every(p => p.escaped || p.done))
        broadcast(room, { t: "allwin", time: m.time }, conn.id);
      break;
    case "win": // legacy client: treat as escaped, does not end the game alone
      me.escaped = true;
      broadcast(room, { t: "escaped", id: conn.id, name: me.name, time: m.time }, conn.id);
      break;
    default: break; // roster 等舊訊息忽略，名單由伺服器維護
  }
}

server.on("upgrade", (req, socket) => {
  if (!(req.url || "").startsWith("/ws") || !req.headers["sec-websocket-key"]) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"); socket.destroy(); return;
  }
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
    "Sec-WebSocket-Accept: " + wsAccept(req.headers["sec-websocket-key"]) + "\r\n\r\n");
  socket.setNoDelay(true);
  const conn = { socket, room: null, id: null };
  let buf = Buffer.alloc(0), frags = [];
  const pingTimer = setInterval(() => wsSendFrame(socket, 0x9, Buffer.alloc(0)), 30000);
  socket.on("data", chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0, opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > 65536) { socket.destroy(); return; }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      let payload = buf.slice(off + maskLen, off + maskLen + len);
      if (masked) {
        const mask = buf.slice(off, off + 4);
        payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
      }
      buf = buf.slice(off + maskLen + len);
      if (opcode === 0x8) { socket.end(); return; }
      if (opcode === 0x9) { wsSendFrame(socket, 0xA, payload); continue; }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x0) {
        frags.push(payload);
        if (fin) {
          const text = Buffer.concat(frags).toString("utf8"); frags = [];
          try { handleMessage(conn, JSON.parse(text)); } catch (e) {}
        }
      }
    }
  });
  const cleanup = () => { clearInterval(pingTimer); leaveRoom(conn); };
  socket.on("close", cleanup);
  socket.on("error", cleanup);
});

server.listen(PORT, () => console.log("Backrooms web server listening on port " + PORT));
