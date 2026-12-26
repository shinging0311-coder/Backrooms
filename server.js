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

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  if (urlPath === "/health") { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end("ok"); }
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
  return { t: "roster", started: room.started, gameMode: room.gameMode || "normal", ghostId: room.ghostId ?? null, mazeLevel: room.mazeLevel || "mid", infectMode: room.infectMode !== false,
    players: [...room.players.entries()].map(([id, p]) =>
      ({ id, name: p.name, x: p.x, y: p.y, a: p.a, outfit: p.outfit || null, escaped: !!p.escaped, done: !!p.done })) };
}
function broadcast(room, obj, exceptId) {
  const text = JSON.stringify(obj);
  for (const [id, p] of room.players) if (id !== exceptId) wsSend(p.socket, text);
}
function sendTo(player, obj) { wsSend(player.socket, JSON.stringify(obj)); }

function leaveRoom(conn) {
  const room = conn.room; if (!room) return;
  room.players.delete(conn.id);
  broadcast(room, { t: "leave", id: conn.id });
  if (room.players.size === 0) { rooms.delete(room.code); }
  else if (room.started && [...room.players.values()].every(p => p.escaped || p.done)) {
    broadcast(room, { t: "allwin", time: Math.round((Date.now() - (room.startAt || Date.now())) / 1000) });
  }
  else if (conn.id === room.hostId) { // 房主離開：換下一個玩家當房主（負責實體）
    room.hostId = Math.min(...room.players.keys());
    const np = room.players.get(room.hostId);
    if (np) sendTo(np, { t: "promote" });
  }
  conn.room = null;
}

function handleMessage(conn, m) {
  if (!m || typeof m.t !== "string") return;
  if (m.t === "create") {
    if (conn.room) return;
    const code = newCode();
    const room = { code, seed: (Math.random() * 1e9) | 0, started: false,
      players: new Map(), nextId: 1, hostId: 0, taken: new Set(), gunsTaken: new Set(), entity: null, winner: null, gameMode: "normal", ghostId: null, mazeLevel: "mid", infectMode: true };
    rooms.set(code, room);
    conn.room = room; conn.id = 0;
    room.players.set(0, { socket: conn.socket, name: String(m.name || "房主").slice(0, 16),
      outfit: m.outfit || null, x: 2.55, y: 2.55, a: 0.6, escaped: false, done: false });
    sendTo(room.players.get(0), { t: "welcome", id: 0, seed: room.seed, started: false, code, host: true, gameMode: room.gameMode, ghostId: room.ghostId, mazeLevel: room.mazeLevel, infectMode: room.infectMode });
    sendTo(room.players.get(0), rosterOf(room));
    console.log("room created", code);
    return;
  }
  if (m.t === "joinRoom") {
    if (conn.room) return;
    const code = String(m.code || "").trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return wsSend(conn.socket, JSON.stringify({ t: "error", msg: "找不到這個房間代碼，確認代碼打對、房主還在房間裡" }));
    if (room.players.size >= 8) return wsSend(conn.socket, JSON.stringify({ t: "error", msg: "房間滿了（最多 8 人）" }));
    const id = room.nextId++;
    conn.room = room; conn.id = id;
    const player = { socket: conn.socket, name: String(m.name || "玩家").slice(0, 16),
      outfit: m.outfit || null, x: 2.55, y: 2.55, a: 0.6, escaped: false, done: false };
    room.players.set(id, player);
    sendTo(player, { t: "welcome", id, seed: room.seed, started: room.started, code, host: false, gameMode: room.gameMode, ghostId: room.ghostId, mazeLevel: room.mazeLevel, infectMode: room.infectMode });
    sendTo(player, rosterOf(room));
    for (const item of room.taken) sendTo(player, { t: "pickup", item });
    for (const gun of room.gunsTaken) sendTo(player, { t: "gunPickup", gun });
    if (room.entity) sendTo(player, { t: "ent", x: room.entity.x, y: room.entity.y });
    broadcast(room, { t: "hello", id, name: player.name, outfit: player.outfit }, id);
    console.log("join", code, "id", id, "players", room.players.size);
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
      broadcast(room, { t: "pos", id: conn.id, x: me.x, y: me.y, a: me.a, e: me.escaped ? 1 : 0, d: me.done ? 1 : 0, pr: m.pr ? 1 : 0, tp: m.tp ? 1 : 0 }, conn.id); // tp: teleport snap (caught / shot), do not slide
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
      if (conn.id === room.hostId && !room.started) {
        if (m.gameMode) room.gameMode = m.gameMode === "ghost" ? "ghost" : "normal";
        if (Number.isInteger(m.ghostId)) room.ghostId = m.ghostId;
        if (["low","mid","high"].includes(m.mazeLevel)) room.mazeLevel = m.mazeLevel;
        if (typeof m.infectMode === "boolean") room.infectMode = m.infectMode;
        if (room.gameMode === "ghost" && room.players.has(room.ghostId))
          room.players.get(room.ghostId).escaped = true; // ghost counts as entity hunter from the start
        room.started = true; room.startAt = Date.now();
        broadcast(room, { t: "start", gameMode: room.gameMode, ghostId: room.ghostId, mazeLevel: room.mazeLevel, infectMode: room.infectMode }, conn.id);
      }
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
      if (!me.escaped && room.players.has(m.id) && (room.players.get(m.id).escaped || m.id === room.ghostId))
        broadcast(room, { t: "shot", id: m.id, x: +m.x || 0, y: +m.y || 0,
          byName: String(m.byName || "玩家").slice(0, 24) }, conn.id);
      break;
    case "shootEnt":
      // runner shot the AI entity: host teleports it farthest from the shooter
      if (!me.escaped)
        broadcast(room, { t: "shootEnt", x: +m.x || 0, y: +m.y || 0,
          byName: String(m.byName || "玩家").slice(0, 24) }, conn.id);
      break;
    case "catch":
      // host (AI entity), the ghost, an escaped hunter, or the victim's own touch detection may report a catch.
      // Victim self-report (id === sender, credit) is relayed so the ghost still gets the catch count.
      if (conn.id === room.hostId || me.escaped || conn.id === room.ghostId || m.id === conn.id)
        broadcast(room, { t: "catch", id: m.id, by: Number.isInteger(m.by) ? m.by : conn.id,
          byName: String(m.byName || "實體").slice(0, 24),
          victimName: String(m.victimName || "").slice(0, 24), credit: m.credit ? 1 : 0 }, conn.id);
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
