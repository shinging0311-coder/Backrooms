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
  ".js": "text/javascript", ".css": "text/css", ".wav": "audio/wav", ".ico": "image/x-icon", ".mp4": "video/mp4" };

// 只提供網頁與圖片等靜態檔，不外露 server.js / package.json 等伺服器檔案
const SERVE_EXT = new Set([".html", ".jpg", ".jpeg", ".png", ".css", ".wav", ".ico", ".mp4"]);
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
  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  if (ext === ".mp4") { // caught videos: stream with Range support (mobile browsers require it), cache hard (client uses ?v= cache-buster)
    fs.stat(file, (err, st) => {
      if (err) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("找不到檔案"); }
      const range = req.headers.range;
      const m = range && /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m && (m[1] !== "" || m[2] !== "")) {
        let start = m[1] === "" ? Math.max(0, st.size - (+m[2] || 0)) : +m[1];
        let end = m[1] === "" || m[2] === "" ? st.size - 1 : Math.min(+m[2], st.size - 1);
        if (start > end || start >= st.size) {
          res.writeHead(416, { "Content-Range": "bytes */" + st.size }); return res.end();
        }
        res.writeHead(206, { "Content-Type": type, "Accept-Ranges": "bytes",
          "Content-Range": "bytes " + start + "-" + end + "/" + st.size,
          "Content-Length": end - start + 1, "Cache-Control": "public, max-age=604800" });
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(200, { "Content-Type": type, "Accept-Ranges": "bytes",
        "Content-Length": st.size, "Cache-Control": "public, max-age=604800" });
      return fs.createReadStream(file).pipe(res);
    });
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("找不到檔案"); }
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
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
function voteCounts(room) {
  const c = { normal: 0, ghost: 0, duel: 0, hide: 0 };
  for (const [id, mode] of room.votes) if (id !== room.hostId && c[mode] !== undefined) c[mode]++;
  return c;
}
function rosterOf(room) {
  return { t: "roster", public: !!room.public, started: room.started, gameMode: room.gameMode || "normal", ghostId: room.ghostId ?? null, mazeLevel: room.mazeLevel || "mid", infectMode: room.infectMode !== false,
    ghostRandom: !!room.ghostRandom, ghostCount: room.ghostCount||1, ghostIds: room.ghostIds||[], mapTheme: room.mapTheme || "backrooms", votes: Object.fromEntries(room.votes), voteCounts: voteCounts(room),
    players: [...room.players.entries()].map(([id, p]) =>
      ({ id, name: p.name, x: p.x, y: p.y, a: p.a, outfit: Object.assign({}, p.outfit || {}, { ghost: ghostKindOf(p) }), escaped: !!p.escaped, done: !!p.done, light: p.light !== false, sk: (p.sk || 0) | formBit(p), gun: p.gunCode || 0, cr: p.crouch ? 1 : 0, voice: !!p.voice })) }; // v7.13 voice state for late joiners
}
const ghostKindOf = p => Math.max(0, Math.min(6, (p && Number.isInteger(p.ghostKind) ? p.ghostKind : (p && p.outfit && p.outfit.ghost)) | 0));
// v7.22 in-game monster pick: whenever a player becomes a ghost they pick from 6
// monsters in game (10s, like 1v1); 7 kinds incl. Kingsley (6). Server assigns a provisional kind (last chosen,
// else random) so others always see a monster; timeout keeps it. Outfit-page ghost
// preview no longer determines the in-game kind.
const KIND_PICK_MS = Math.max(300, +process.env.KIND_PICK_MS || 10000);
function setGhostKind(room, id, kind) {
  const p = room.players.get(id); if (!p) return;
  p.ghostKind = Math.max(0, Math.min(6, kind | 0)); p.lastGhostKind = p.ghostKind;
  p.outfit = Object.assign({}, p.outfit || {}, { ghost: p.ghostKind });
  if (p.ghostKind !== 5) p.formHuman = false;
  broadcast(room, { t: "kindSet", id, kind: p.ghostKind });
}
function cancelKindPick(room, id) {
  const p = room.players.get(id);
  if (p && p.kindPickTimer) { clearTimeout(p.kindPickTimer); p.kindPickTimer = null; }
  if (p) p.kindPickPending = false;
}
function startKindPick(room, id) {
  const p = room.players.get(id); if (!p || room.gameMode === "duel") return; // 1v1 has its own pick phase
  cancelKindPick(room, id);
  const provisional = Number.isInteger(p.lastGhostKind) ? p.lastGhostKind : (Math.random() * 7) | 0;
  setGhostKind(room, id, provisional);
  p.kindPickPending = true;
  sendTo(p, { t: "kindPick", pickMs: KIND_PICK_MS, kind: provisional });
  p.kindPickTimer = setTimeout(() => { p.kindPickTimer = null; p.kindPickPending = false;
    if (room.players.get(id) === p) sendTo(p, { t: "kindSet", id, kind: ghostKindOf(p), timeout: 1 }); }, KIND_PICK_MS);
}
// v7.14 shapeshifter (kind 5): server-authoritative form. Human form cannot catch;
// reverting to monster starts the 25s cooldown before it can disguise again.
function formBit(p) { return p && p.formHuman && ghostKindOf(p) === 5 ? 8 : 0; }
// v7.28 Kingsley (kind 6) mouth traps: server authoritative. Max 5 per owner
// (6th replaces oldest), 10s cooldown, step = root 1.5s, 2nd step sanity -> 0.
const TRAP_MAX = 5, TRAP_CD_MS = Math.max(200, +process.env.TRAP_CD_MS || 10000), TRAP_R = 0.65;
function clearTraps(room) { room.traps = []; room.trapCd = {}; broadcast(room, { t: "traps", list: [] }); }
function placeTrap(room, owner, x, y) {
  if (!room.traps) room.traps = [];
  if (!room.trapCd) room.trapCd = {};
  const now = Date.now();
  if (now < (room.trapCd[owner] || 0)) return null;
  room.trapCd[owner] = now + TRAP_CD_MS;
  const mine = room.traps.filter(q => q.owner === owner);
  let removedId = null;
  if (mine.length >= TRAP_MAX) { removedId = mine[0].id; room.traps = room.traps.filter(q => q.id !== removedId); }
  const trap = { id: (room.trapSeq = (room.trapSeq || 0) + 1), owner, x: +(+x).toFixed(2), y: +(+y).toFixed(2) };
  room.traps.push(trap);
  broadcast(room, { t: "trapAdd", trap, removedId });
  return trap;
}
function checkTrapStep(room, id, p) {
  if (!room.traps || !room.traps.length || p.escaped || p.done || p.spectator || p.elim) return;
  if (room.gameMode === "duel" && (!room.duel || room.duel.phase !== "play")) return;
  const now = Date.now();
  if (now < (p.trapImmuneUntil || 0)) return;
  const trap = room.traps.find(q => Math.hypot(p.x - q.x, p.y - q.y) < TRAP_R);
  if (!trap) return;
  room.traps = room.traps.filter(q => q.id !== trap.id);
  p.trapSteps = (p.trapSteps || 0) + 1;
  p.trapImmuneUntil = now + 2000;
  broadcast(room, { t: "trapHit", trapId: trap.id, id, steps: p.trapSteps,
    rootMs: 1500, sanityZero: p.trapSteps >= 2 ? 1 : 0 });
}
function broadcast(room, obj, exceptId) {
  const text = JSON.stringify(obj);
  for (const [id, p] of room.players) if (id !== exceptId) wsSend(p.socket, text);
}
function sendTo(player, obj) { wsSend(player.socket, JSON.stringify(obj)); }

const PUBLIC_MAX = 8;          // 公開配對一房最多 8 人，滿 2 人後房主按開始按鈕手動開始
// Respawn weapon v7.5 (Normal + Ghost modes only), ratio based:
// ghosts >= 3x humans -> Gatling 50; else ghosts >= 2x humans -> AK-47 15; else none.
// e.g. 2H4G AK, 1H3G Gatling, 2H6G Gatling. Player ghosts only (escaped-turned-entity counts);
// AI entity is NOT counted. Solo / 1v1 gets nothing. Granted only on respawn after caught.
function respawnWeaponFor(room) {
  if (!room || room.gameMode === "duel" || room.gameMode === "hide" || room.players.size < 2) return null;
  let humans = 0, ghosts = 0;
  for (const p of room.players.values()) { if (p.escaped) ghosts++; else if (!p.done) humans++; }
  if (humans < 1 || ghosts < 1) return null;
  if (ghosts >= humans * 3) return "gatling";
  if (ghosts >= humans * 2) return "ak";
  return null;
}
// v7.4 blackout: once per match (per round in 1v1), random time, warning flicker 2s before,
// server-synced so every player goes dark together. Normal/ghost: 60-150s in, 8s dark. 1v1 round: 45-90s in, 5s dark.
function clearBlackout(room) {
  if (room.blackoutTimer) { clearTimeout(room.blackoutTimer); room.blackoutTimer = null; }
  if (room.blackoutWarnTimer) { clearTimeout(room.blackoutWarnTimer); room.blackoutWarnTimer = null; }
}
function scheduleBlackout(room) {
  clearBlackout(room);
  const duel = room.gameMode === "duel";
  const delay = duel ? 45000 + Math.random() * 45000 : 60000 + Math.random() * 90000;
  const dur = duel ? 5000 : 8000;
  room.blackoutWarnTimer = setTimeout(() => {
    if (room.started && room.players.size > 0) broadcast(room, { t: "blackoutWarn" });
  }, Math.max(0, delay - 2000));
  room.blackoutTimer = setTimeout(() => {
    if (room.started && room.players.size > 0) broadcast(room, { t: "blackout", dur });
  }, delay);
}
// v7.6 single-ghost sense: in Normal + Ghost modes, when exactly ONE player ghost
// is hunting, every 10s that ghost's minimap reveals ALL humans for 1.5s
// (overrides flashlight-off / crouch hiding). 1v1 excluded (duel). Server-timed;
// cycle starts when ghost count becomes 1, stops when it changes, restarts back at 1.
function soleGhost(room) {
  if (!room.started || room.gameMode === "duel" || room.gameMode === "hide") return null;
  let ghost = null, humans = 0;
  for (const p of room.players.values()) {
    if (p.escaped) { if (ghost) return null; ghost = p; }
    else if (!p.done) humans++;
  }
  return ghost && humans >= 1 ? ghost : null;
}
function clearReveal(room) {
  if (room.revealTimer) { clearTimeout(room.revealTimer); room.revealTimer = null; }
}
function updateReveal(room) {
  if (!soleGhost(room)) { clearReveal(room); return; }
  if (room.revealTimer) return; // cycle already running
  room.revealTimer = setTimeout(() => {
    room.revealTimer = null;
    const ghost = soleGhost(room);
    if (ghost) sendTo(ghost, { t: "senseReveal", dur: 1500 }); // ghost only, humans not notified
    updateReveal(room); // next pulse 10s later if still exactly one ghost
  }, 10000);
}
const DUEL_PICK_MS = 10000, DUEL_ROUND_MS = 180000; // 1v1: 10s to pick entity, 3:00 per round, timeout = ghost wins the round
function duelPickMsg(room, extra) {
  const d = room.duel;
  return Object.assign({ t: "duelPick", round: d.round, ghostId: d.ghostId, humanId: d.humanId,
    scores: d.scores, pickMs: DUEL_PICK_MS, seed: d.seed }, extra || {});
}
function duelBeginPick(room, extra) {
  const d = room.duel;
  clearTraps(room); for (const p of room.players.values()) p.trapSteps = 0;
  d.phase = "pick"; d.seed = (Math.random() * 1e9) | 0; room.seed = d.seed;
  room.taken.clear(); room.gunsTaken.clear();
  for (const [id, p] of room.players) { p.escaped = id === d.ghostId; p.done = false; p.spectator=false; p.formHuman = false; }
  room.ghostId = d.ghostId;
  if (d.pickTimer) clearTimeout(d.pickTimer);
  if (d.roundTimer) clearTimeout(d.roundTimer);
  d.pickTimer = setTimeout(() => duelBeginRound(room, (Math.random() * 7) | 0), DUEL_PICK_MS); // no pick in 10s -> random entity
  broadcast(room, duelPickMsg(room, extra));
}
function duelBeginRound(room, kind) {
  const d = room.duel; if (!d || d.phase !== "pick") return;
  if (d.pickTimer) { clearTimeout(d.pickTimer); d.pickTimer = null; }
  d.phase = "play"; d.kind = Math.max(0, Math.min(6, kind | 0));
  for (const p of room.players.values()) { p.formHuman = false; p.formCdUntil = 0; }
  const ghost = room.players.get(d.ghostId);
  if (ghost) { ghost.escaped = true; ghost.ghostKind = d.kind; ghost.lastGhostKind = d.kind; ghost.outfit = Object.assign({}, ghost.outfit || {}, { ghost: d.kind }); }
  const human = room.players.get(d.humanId);
  if (human) { human.escaped = false; human.done = false; }
  room.startAt = Date.now(); room.catchSeen = new Map();
  scheduleBlackout(room); // once per 1v1 round
  if (d.roundTimer) clearTimeout(d.roundTimer);
  d.roundTimer = setTimeout(() => duelEndRound(room, d.ghostId, "time"), DUEL_ROUND_MS);
  broadcast(room, { t: "duelRound", round: d.round, ghostId: d.ghostId, humanId: d.humanId, kind: d.kind,
    seed: d.seed, scores: d.scores, roundMs: DUEL_ROUND_MS });
}
function duelEndRound(room, winnerId, reason) {
  const d = room.duel; if (!d || d.phase !== "play") return;
  clearBlackout(room);
  if (d.roundTimer) { clearTimeout(d.roundTimer); d.roundTimer = null; }
  d.scores[winnerId] = (d.scores[winnerId] || 0) + 1;
  if (d.scores[winnerId] >= 2) { // first to 2 rounds wins the match
    d.phase = "over";
    broadcast(room, { t: "duelEnd", winnerId, scores: d.scores, reason, round: d.round });
    return;
  }
  const ids = [...room.players.keys()];
  const prevGhost = d.ghostId;
  d.round++;
  // round 2: swap ghost; round 3 (1:1): random ghost
  d.ghostId = d.round === 2 ? ids.find(id => id !== prevGhost) : ids[(Math.random() * ids.length) | 0];
  d.humanId = ids.find(id => id !== d.ghostId);
  duelBeginPick(room, { lastWinner: winnerId, reason });
}
function duelSurrender(room, loserId) {
  const d = room.duel; if (!d || d.phase === "over") return;
  if (d.pickTimer) clearTimeout(d.pickTimer);
  if (d.roundTimer) clearTimeout(d.roundTimer);
  d.phase = "over";
  const winnerId = [...room.players.keys()].find(id => id !== loserId);
  if (winnerId !== undefined) d.scores[winnerId] = Math.max(2, d.scores[winnerId] || 0);
  broadcast(room, { t: "duelEnd", winnerId, scores: d.scores, reason: "surrender", round: d.round, loserId }, loserId);
}

// v7.18 hide-and-seek: 1 human hunter (Gatling, infinite) vs many ghosts who flee.
// Ghosts see hunter on minimap; hunter sees no ghosts until final minute reveal.
// Shot ghost is eliminated (spectates). Hunter eliminates all = hunter wins; timeout = ghosts win.
const HIDE_ROUND_MS = Math.max(1000, +process.env.HIDE_ROUND_MS || 180000), HIDE_REVEAL_MS = Math.min(60000, Math.floor(HIDE_ROUND_MS/3)); // final third (60s of 3:00) reveal
function clearHide(room){ if(room.hide){clearTimeout(room.hide.timer);clearTimeout(room.hide.revealTimer);} }
function hideAlive(room){ return room.hide ? [...room.hide.alive].filter(id=>room.players.has(id)) : []; }
function hideEnd(room, winner, reason){
  const h=room.hide; if(!h||h.over) return; h.over=true; clearHide(room); clearBlackout(room); clearReveal(room);
  broadcast(room,{t:"hideEnd",winner,reason,hunterId:h.hunterId,remaining:hideAlive(room).length});
}
function hideEliminate(room,id,reason){
  const h=room.hide; if(!h||h.over||!h.alive.has(id)) return false;
  h.alive.delete(id); cancelKindPick(room,id); const p=room.players.get(id); if(p){p.elim=true;p.done=true;p.formHuman=false;}
  broadcast(room,{t:"hideElim",id,reason:reason||"shot",remaining:hideAlive(room).length,hunterId:h.hunterId});
  if(hideAlive(room).length===0) hideEnd(room,"hunter","all");
  return true;
}
function startHide(room, rematch){
  clearHide(room); clearTraps(room); for (const p of room.players.values()) p.trapSteps = 0;
  if(rematch) room.seed=(Math.random()*1e9)|0;
  const ids=[...room.players.keys()];
  let hunterId = room.ghostRandom ? ids[(Math.random()*ids.length)|0] : room.ghostId;
  if(!room.players.has(hunterId)) hunterId=room.hostId;
  room.ghostId=hunterId; room.started=true; room.startAt=Date.now(); room.catchSeen=new Map();
  room.taken.clear(); room.gunsTaken.clear();
  const alive=new Set();
  for(const [id,p] of room.players){ p.escaped=id!==hunterId; p.done=false; p.spectator=false; p.elim=false; p.formHuman=false; p.formCdUntil=0; if(id!==hunterId) alive.add(id); }
  room.hide={hunterId,alive,over:false,endsAt:Date.now()+HIDE_ROUND_MS,
    revealTimer:setTimeout(()=>{ if(room.hide&&!room.hide.over) broadcast(room,{t:"hideReveal",remaining:hideAlive(room).length}); },HIDE_ROUND_MS-HIDE_REVEAL_MS),
    timer:setTimeout(()=>hideEnd(room,"ghosts","time"),HIDE_ROUND_MS)};
  broadcast(room,{t:rematch?"hideStart":"start",gameMode:"hide",ghostId:hunterId,hunterId,seed:room.seed,
    mazeLevel:room.mazeLevel,mapTheme:room.mapTheme||"backrooms",roundMs:HIDE_ROUND_MS,revealMs:HIDE_REVEAL_MS,
    ghostRandom:!!room.ghostRandom,randomGhostName:room.ghostRandom?room.players.get(hunterId).name:null,rematch:rematch?1:0});
  for (const id of alive) startKindPick(room, id); // v7.22 ghosts pick monster in game
}
function startRoom(room) {
  if (room.started) return;
  if (room.matchTimer) { clearTimeout(room.matchTimer); room.matchTimer = null; }
  let randomGhostName = null;
  if (room.gameMode === "ghost") {
    const ids = [...room.players.keys()];
    const want = Math.max(1, Math.min(5, room.ghostCount||1, ids.length-1));
    let picked = (room.ghostIds||[]).filter(id=>room.players.has(id)).slice(0,want);
    if (room.ghostRandom) { const pool=ids.slice(); picked=[];
      while(picked.length<want&&pool.length) picked.push(pool.splice((Math.random()*pool.length)|0,1)[0]); }
    else { if(room.players.has(room.ghostId)&&!picked.includes(room.ghostId)) picked.unshift(room.ghostId);
      for(const id of ids){ if(picked.length>=want)break; if(!picked.includes(id))picked.push(id);} picked=picked.slice(0,want); }
    room.ghostIds=picked; room.ghostId=picked[0];
    for(const id of picked) room.players.get(id).escaped=true;
    randomGhostName = picked.map(id=>room.players.get(id).name).join("、");
  }
  if (room.gameMode === "hide") { startHide(room,false); return; }
  room.started = true; room.startAt = Date.now(); room.catchSeen = new Map(); clearTraps(room);
  for (const p of room.players.values()) { p.trapSteps = 0; p.formHuman = false; p.formCdUntil = 0; p.spectator=false; if(room.gameMode==="normal"){p.escaped=false;p.done=false;} }
  if (room.gameMode !== "duel") scheduleBlackout(room); // once per match
  updateReveal(room); // v7.6: ghost mode starts with exactly one ghost
  if (room.gameMode === "duel") {
    const ids = [...room.players.keys()];
    const ghostId = ids[(Math.random() * ids.length) | 0]; // round 1 ghost is random
    room.duel = { round: 1, scores: { [ids[0]]: 0, [ids[1]]: 0 }, ghostId,
      humanId: ids.find(id => id !== ghostId), phase: "pick", seed: room.seed, pickTimer: null, roundTimer: null, kind: 0 };
    broadcast(room, { t: "start", gameMode: room.gameMode, ghostId, mazeLevel: room.mazeLevel, mapTheme: room.mapTheme || "backrooms",
      infectMode: room.infectMode, seed: room.seed,
      duel: { round: 1, ghostId, humanId: room.duel.humanId, scores: room.duel.scores, pickMs: DUEL_PICK_MS } });
    duelBeginPick(room);
    return;
  }
  broadcast(room, { t: "start", gameMode: room.gameMode, ghostId: room.ghostId, mazeLevel: room.mazeLevel, mapTheme: room.mapTheme || "backrooms",
    infectMode: room.infectMode, ghostRandom: !!room.ghostRandom, ghostCount: room.ghostCount||1, ghostIds: room.ghostIds||[], randomGhostName });
  if (room.gameMode === "ghost") for(const id of (room.ghostIds||[])) startKindPick(room, id);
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
    players: new Map(), nextId: 1, hostId: 0, taken: new Set(), gunsTaken: new Set(), entity: null, winner: null, gameMode: "normal", ghostId: null, mazeLevel: "mid", mapTheme: "backrooms", infectMode: true, ghostCount: 1, ghostIds: [], catchSeen: new Map(), votes: new Map(), ghostRandom: false, duel: null, hide: null, traps: [], trapCd: {}, trapSeq: 0 };
  rooms.set(code, room);
  return room;
}
function addPlayer(conn, room, m, isHost) {
  const id = isHost ? 0 : room.nextId++;
  conn.room = room; conn.id = id;
  const player = { socket: conn.socket, name: String(m.name || (isHost ? "房主" : "玩家")).slice(0, 16),
    outfit: Object.assign({}, m.outfit || {}, { ghost: 0 }), ghostKind: 0, lastGhostKind: null, kindPickPending: false, kindPickTimer: null, x: 2.55, y: 2.55, a: 0.6, escaped: false, done: false, spectator: false, light: true, sk: 0, voice: false, formHuman: false, formCdUntil: 0, trapSteps: 0, trapImmuneUntil: 0 };
  room.players.set(id, player);
  sendTo(player, { t: "welcome", id, seed: room.seed, started: room.started, code: room.code, public: !!room.public, host: isHost, gameMode: room.gameMode, ghostId: room.ghostId, mazeLevel: room.mazeLevel, mapTheme: room.mapTheme || "backrooms", infectMode: room.infectMode, ghostRandom: !!room.ghostRandom, ghostCount: room.ghostCount||1, ghostIds: room.ghostIds||[], votes: Object.fromEntries(room.votes), voteCounts: voteCounts(room) });
  sendTo(player, rosterOf(room));
  for (const item of room.taken) sendTo(player, { t: "pickup", item });
  for (const gun of room.gunsTaken) sendTo(player, { t: "gunPickup", gun });
  if (room.traps && room.traps.length) sendTo(player, { t: "traps", list: room.traps });
  if (room.entity) sendTo(player, { t: "ent", x: room.entity.x, y: room.entity.y, kind: room.entity.kind || 0, form: room.entity.form || 0, list: room.entity.list||null });
  if (!isHost) broadcast(room, { t: "hello", id, name: player.name, outfit: player.outfit }, id);
  return player;
}

function leaveRoom(conn) {
  const room = conn.room; if (!room) return;
  cancelKindPick(room, conn.id);
  room.votes.delete(conn.id);
  if (room.duel && room.started && room.gameMode === "duel" && room.duel.phase !== "over")
    duelSurrender(room, conn.id); // leaving a 1v1 mid-match loses the match
  const hideRole = room.started && room.gameMode === "hide" && room.hide && !room.hide.over
    ? (conn.id === room.hide.hunterId ? "hunter" : room.hide.alive.has(conn.id) ? "ghost" : null) : null;
  room.players.delete(conn.id);
  broadcast(room, { t: "leave", id: conn.id });
  if (room.players.size === 0) { if (room.matchTimer) clearTimeout(room.matchTimer); clearBlackout(room); clearReveal(room); clearHide(room); if (room.duel) { clearTimeout(room.duel.pickTimer); clearTimeout(room.duel.roundTimer); } rooms.delete(room.code); }
  else if (hideRole === "hunter") hideEnd(room, "ghosts", "hunterLeft");
  else if (hideRole === "ghost") hideEliminate(room, conn.id, "left");
  else if (room.started && room.gameMode !== "hide" && [...room.players.values()].every(p => p.escaped || p.done)) {
    broadcast(room, { t: "allwin", time: Math.round((Date.now() - (room.startAt || Date.now())) / 1000) });
  }
  else if (conn.id === room.hostId) { // 房主離開：換下一個玩家當房主（負責實體）
    room.hostId = Math.min(...room.players.keys());
    const np = room.players.get(room.hostId);
    if (np) sendTo(np, { t: "promote" });
  }
  conn.room = null;
  updateReveal(room); // v7.6: ghost count may have changed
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
      if (r.public && !r.started && r.players.size > 0 && r.players.size < (r.gameMode === "duel" ? 2 : PUBLIC_MAX) &&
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
    if (room.gameMode === "duel" && room.players.size >= 2) return wsSend(conn.socket, JSON.stringify({ t: "error", code: "duelFull", msg: "1v1 房間最多 2 人，已經滿了" }));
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
      if (m.outfit) me.outfit = Object.assign({}, m.outfit, { ghost: ghostKindOf(me) }); // outfit preview does not set kind
      broadcast(room, { t: "hello", id: conn.id, name: me.name, outfit: me.outfit }, conn.id);
      break;
    case "pos":
      me.x = +m.x || 0; me.y = +m.y || 0; me.a = +m.a || 0;
      const wasEscaped = me.escaped, wasDone = me.done;
      if (room.gameMode === "hide") { /* roles/elimination server-authoritative */ }
      else if (room.gameMode === "duel") { me.escaped = !!m.e; if (m.d) me.done = true; }
      else if (room.gameMode === "normal") { /* escaped/done/spectator only via escaped msg */ }
      else { if (m.e) me.escaped = true; if (m.d) me.done = true; }
      if (me.escaped !== wasEscaped || me.done !== wasDone) updateReveal(room); // v7.6
      if (m.lt !== undefined) me.light = !!m.lt; // flashlight on/off: ghosts hide light-off humans on minimap
      if (Number.isInteger(m.sk)) me.sk = m.sk & 7; // ghost skill state: 1 puddle, 2 phase, 4 dash (8 = shapeshifter human form, server-only)
      me.gunCode = [0, 1, 2, 3].includes(m.gn) ? m.gn : (m.gn ? 1 : 0); // 0 none, 1 pistol, 2 AK-47, 3 Gatling
      me.crouch = !me.escaped && !me.done && !me.elim && !!m.cr; // v7.4 crouch: humans only, ghosts forced standing
      checkTrapStep(room, conn.id, me);
      broadcast(room, { t: "pos", id: conn.id, x: me.x, y: me.y, a: me.a, e: me.escaped ? 1 : 0, d: me.done ? 1 : 0, pr: m.pr ? 1 : 0, tp: m.tp ? 1 : 0, lt: me.light === false ? 0 : 1, sk: (me.sk || 0) | formBit(me), gn: me.gunCode, spec: me.spectator?1:0, cr: me.crouch ? 1 : 0 }, conn.id); // tp: teleport snap (caught / shot), do not slide
      break;
    case "modeSel":
      if (conn.id === room.hostId && !room.started) {
        room.gameMode = ["ghost", "duel", "hide"].includes(m.gameMode) ? m.gameMode : "normal";
        room.ghostId = Number.isInteger(m.ghostId) ? m.ghostId : null;
        if (typeof m.ghostRandom === "boolean") room.ghostRandom = m.ghostRandom;
        if (["low","mid","high"].includes(m.mazeLevel)) room.mazeLevel = m.mazeLevel;
        if (["backrooms","pool"].includes(m.mapTheme)) room.mapTheme = m.mapTheme; // v7.6 map theme (visual only, same maze)
        if (typeof m.infectMode === "boolean") room.infectMode = m.infectMode;
        if (Number.isInteger(m.ghostCount)) room.ghostCount = Math.max(1, Math.min(5, m.ghostCount));
        if (Array.isArray(m.ghostIds)) room.ghostIds = m.ghostIds.filter(id=>Number.isInteger(id)&&room.players.has(id)).slice(0,5);
        broadcast(room, { t: "modeSel", gameMode: room.gameMode, ghostId: room.ghostId, mazeLevel: room.mazeLevel, mapTheme: room.mapTheme, infectMode: room.infectMode, ghostRandom: !!room.ghostRandom, ghostCount: room.ghostCount||1, ghostIds: room.ghostIds||[] }, conn.id);
      }
      break;
    case "vote": // mode recommendation dots: non-host players vote, one vote each, tap again to cancel
      if (conn.id !== room.hostId && !room.started && ["normal", "ghost", "duel", "hide"].includes(m.mode)) {
        if (room.votes.get(conn.id) === m.mode) room.votes.delete(conn.id);
        else room.votes.set(conn.id, m.mode);
        broadcast(room, { t: "votes", votes: Object.fromEntries(room.votes), voteCounts: voteCounts(room) });
      }
      break;
    case "start":
      if (conn.id === room.hostId && !room.started) {
        if (m.gameMode) room.gameMode = ["ghost", "duel", "hide"].includes(m.gameMode) ? m.gameMode : "normal";
        if (Number.isInteger(m.ghostId)) room.ghostId = m.ghostId;
        if (typeof m.ghostRandom === "boolean") room.ghostRandom = m.ghostRandom;
        if (["low","mid","high"].includes(m.mazeLevel)) room.mazeLevel = m.mazeLevel;
        if (["backrooms","pool"].includes(m.mapTheme)) room.mapTheme = m.mapTheme;
        if (typeof m.infectMode === "boolean") room.infectMode = m.infectMode;
        if (Number.isInteger(m.ghostCount)) room.ghostCount = Math.max(1, Math.min(5, m.ghostCount));
        if (Array.isArray(m.ghostIds)) room.ghostIds = m.ghostIds.filter(id=>Number.isInteger(id)&&room.players.has(id)).slice(0,5);
        if (room.public && room.players.size < 2) { sendTo(me, { t: "startError", code: "publicNeed2" }); break; }
        if (room.gameMode === "ghost" && room.players.size < 2) { sendTo(me, { t: "startError", code: "ghostNeed2" }); break; }
        if (room.gameMode === "duel" && room.players.size !== 2) { sendTo(me, { t: "startError", code: "duelNeed2" }); break; }
        if (room.gameMode === "hide" && room.players.size < 2) { sendTo(me, { t: "startError", code: "hideNeed2" }); break; }
        startRoom(room); // everyone (host included) starts from the server echo: random ghost / duel roles come from here
      }
      break;
    case "kindPick": // v7.22 in-game monster pick (server authoritative)
      if (me.kindPickPending && me.escaped && Number.isInteger(m.kind) && m.kind >= 0 && m.kind <= 6) {
        cancelKindPick(room, conn.id);
        setGhostKind(room, conn.id, m.kind);
      }
      break;
    case "duelPick":
      if (room.gameMode === "duel" && room.duel && room.duel.phase === "pick" && conn.id === room.duel.ghostId)
        duelBeginRound(room, Number.isInteger(m.kind) ? m.kind : 0);
      break;
    case "duelRematch":
      if (room.gameMode === "duel" && room.duel && room.duel.phase === "over" && room.players.size === 2) {
        const ids = [...room.players.keys()];
        const ghostId = ids[(Math.random() * ids.length) | 0];
        room.duel = { round: 1, scores: { [ids[0]]: 0, [ids[1]]: 0 }, ghostId,
          humanId: ids.find(id => id !== ghostId), phase: "pick", seed: room.seed, pickTimer: null, roundTimer: null, kind: 0 };
        room.started = true; room.startAt = Date.now();
        duelBeginPick(room, { rematch: 1 });
      }
      break;
    case "hideRematch":
      if (room.gameMode === "hide" && room.hide && room.hide.over && room.players.size >= 2) {
        if (conn.id === room.hostId) { // host may change hunter / random for the rematch
          if (Number.isInteger(m.ghostId) && room.players.has(m.ghostId)) room.ghostId = m.ghostId;
          if (typeof m.ghostRandom === "boolean") room.ghostRandom = m.ghostRandom;
        }
        startHide(room, true);
      }
      break;
    case "surrender": {
      if (!room.started) break;
      if (room.gameMode === "duel") { duelSurrender(room, conn.id); break; }
      if (room.gameMode === "hide" && room.hide && !room.hide.over) {
        broadcast(room, { t: "surrendered", id: conn.id, name: me.name }, conn.id);
        if (conn.id === room.hide.hunterId) hideEnd(room, "ghosts", "surrender");
        else hideEliminate(room, conn.id, "surrender");
        break; // stays in room as spectator, can rematch
      }
      cancelKindPick(room, conn.id);
      const wasGhost = room.gameMode === "ghost" && me.escaped;
      const wasHost = conn.id === room.hostId;
      broadcast(room, { t: "surrendered", id: conn.id, name: me.name }, conn.id);
      room.players.delete(conn.id); room.votes.delete(conn.id);
      broadcast(room, { t: "leave", id: conn.id }, conn.id);
      conn.room = null;
      if (room.players.size === 0) { clearReveal(room); rooms.delete(room.code); break; }
      if (room.players.size === 1 || [...room.players.values()].every(p => p.escaped || p.done)) {
        broadcast(room, { t: "allwin", time: Math.round((Date.now() - (room.startAt || Date.now())) / 1000) });
        break;
      }
      if (wasHost) { // host surrendered: next player takes over the AI entity
        room.hostId = Math.min(...room.players.keys());
        const np = room.players.get(room.hostId);
        if (np) sendTo(np, { t: "promote" });
      }
      if (wasGhost && ![...room.players.values()].some(p=>p.escaped)) { // last ghost surrendered: draw a new ghost
        const ids = [...room.players.keys()].filter(id => !room.players.get(id).done);
        if (ids.length) {
          room.ghostId = ids[(Math.random() * ids.length) | 0];
          room.players.get(room.ghostId).escaped = true;
          broadcast(room, { t: "newGhost", ghostId: room.ghostId, name: room.players.get(room.ghostId).name });
          startKindPick(room, room.ghostId);
        }
      }
      updateReveal(room); // v7.6: surrender / replacement ghost changes the count
      break;
    }
    case "emote":
      // v7.1 human-only emotes （招手/挑釁/跳舞）: ghosts/done players are rejected server-side
      if (room.started && !me.escaped && !me.done && Number.isInteger(m.emote) && m.emote >= 0 && m.emote <= 2) {
        const now = Date.now();
        if (now - (me.lastEmoteAt || 0) >= 400) { // light rate limit, no emote spam
          me.lastEmoteAt = now;
          broadcast(room, { t: "emote", id: conn.id, emote: m.emote }, conn.id);
        }
      }
      break;
    case "emoteCancel":
      if (!me.escaped && !me.done) broadcast(room, { t: "emoteCancel", id: conn.id }, conn.id);
      break;
    case "voiceState": // v7.13 voice chat presence (mic on/off), relayed to the room
      me.voice = !!m.on;
      broadcast(room, { t: "voiceState", id: conn.id, on: me.voice ? 1 : 0 }, conn.id);
      break;
    case "rtc": { // v7.13 WebRTC signaling relay ONLY (offer/answer/ICE); audio is peer-to-peer, never touches the server
      const target = Number.isInteger(m.to) ? room.players.get(m.to) : null;
      if (!target || m.to === conn.id) break;
      if (!["offer", "answer", "ice"].includes(m.kind)) break;
      let size = 0; try { size = JSON.stringify(m.data || null).length; } catch (e) { break; }
      if (size > 20000) break; // SDP/ICE are small; anything bigger is not signaling
      sendTo(target, { t: "rtc", from: conn.id, kind: m.kind, data: m.data });
      break;
    }
    case "chat": {
      // v7.4 quick chat: phrase id (rendered in each receiver's language) or typed text.
      // Rate limited, length capped, control chars / angle brackets stripped server-side.
      const now = Date.now();
      if (now - (me.lastChatAt || 0) < 800) break;
      if (Number.isInteger(m.phrase) && m.phrase >= 0 && m.phrase <= 3) {
        me.lastChatAt = now;
        broadcast(room, { t: "chat", id: conn.id, name: me.name, phrase: m.phrase, ghost: me.escaped ? 1 : 0 });
      } else {
        const text = String(m.text || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 60);
        if (!text) break;
        me.lastChatAt = now;
        broadcast(room, { t: "chat", id: conn.id, name: me.name, text, ghost: me.escaped ? 1 : 0 });
      }
      break;
    }
    case "skill": {
      // ghost skill event (dash/puddle/roar/phase/teleport/shapeshift): only entity hunters may use skills
      if (me.elim || me.kindPickPending || !((me.escaped || conn.id === room.ghostId) && Number.isInteger(m.kind) && m.kind === ghostKindOf(me))) break;
      if (m.kind === 5) { // shapeshifter: server decides the form, client request is only a toggle intent
        if (ghostKindOf(me) !== 5) break;
        const now = Date.now();
        if (me.formHuman) { me.formHuman = false; me.formCdUntil = now + 25000; } // revert: 25s cooldown starts
        else if (now >= (me.formCdUntil || 0)) me.formHuman = true; // disguise
        else { sendTo(me, { t: "skill", id: conn.id, kind: 5, form: 0, x: me.x, y: me.y }); break; } // rejected: correction
        broadcast(room, { t: "skill", id: conn.id, kind: 5, form: me.formHuman ? 1 : 0, x: +m.x || 0, y: +m.y || 0 }); // incl. sender = authoritative ack
        break;
      }
      if (m.kind === 6) { // Kingsley mouth trap at his feet (server position, not client-claimed)
        const trap = placeTrap(room, conn.id, me.x, me.y);
        if (!trap) sendTo(me, { t: "trapReject" });
        break;
      }
      broadcast(room, { t: "skill", id: conn.id, kind: m.kind, x: +m.x || 0, y: +m.y || 0 }, conn.id);
      break;
    }
    case "aiTrap": // host-simulated AI Kingsley places a trap (normal mode)
      if (conn.id === room.hostId && room.gameMode === "normal" && room.started)
        placeTrap(room, "ai" + (Number.isInteger(m.ent) ? Math.max(0, Math.min(4, m.ent)) : 0), +m.x || 0, +m.y || 0);
      break;
    case "ent":
      if (conn.id === room.hostId) {
        room.entity = { x: +m.x || 0, y: +m.y || 0, kind: Number.isInteger(m.kind) ? Math.max(0, Math.min(6, m.kind)) : 0, form: m.form ? 1 : 0, list: Array.isArray(m.list)?m.list.slice(0,5).map(e=>({x:+e.x||0,y:+e.y||0,kind:Math.max(0,Math.min(6,e.kind|0)),form:e.form?1:0})):null };
        broadcast(room, { t: "ent", x: room.entity.x, y: room.entity.y, kind: room.entity.kind, form: room.entity.form, list: room.entity.list }, conn.id);
      }
      break;
    case "pickup":
      if (!me.done && Number.isInteger(m.item) && !room.taken.has(m.item)) {
        room.taken.add(m.item);
        broadcast(room, { t: "pickup", item: m.item }, conn.id);
      }
      break;
    case "gunPickup":
      if (!me.done && Number.isInteger(m.gun) && !room.gunsTaken.has(m.gun)) {
        room.gunsTaken.add(m.gun);
        broadcast(room, { t: "gunPickup", gun: m.gun }, conn.id);
      }
      break;
    case "shot":
      if (room.gameMode === "hide") { // hunter shot a ghost: eliminated, spectates
        if (room.hide && !room.hide.over && conn.id === room.hide.hunterId && room.hide.alive.has(m.id)) {
          addScore("ghostHits", me.name);
          hideEliminate(room, m.id, "shot");
        }
        break;
      }
      // runner shot a ghost/entity player: target teleports farthest from shooter
      if (!me.escaped && !me.done && room.players.has(m.id) && (room.players.get(m.id).escaped || m.id === room.ghostId)) {
        const tgt = room.players.get(m.id); if (tgt.formHuman) { tgt.formHuman = false; tgt.formCdUntil = Date.now() + 25000; } // shot reveals shapeshifter
        addScore("ghostHits", me.name); // 排行榜：打鬼次數
        broadcast(room, { t: "shot", id: m.id, x: +m.x || 0, y: +m.y || 0,
          byName: String(m.byName || "玩家").slice(0, 24) }, conn.id);
      }
      break;
    case "shootEnt":
      if (room.gameMode === "hide") break; // no AI entity in hide-and-seek
      // runner shot the AI entity: host teleports it farthest from the shooter
      if (!me.escaped && !me.done) {
        addScore("ghostHits", me.name); // 排行榜：打鬼次數（打中 AI 實體也算）
        broadcast(room, { t: "shootEnt", x: +m.x || 0, y: +m.y || 0,
          byName: String(m.byName || "玩家").slice(0, 24) }, conn.id);
      }
      break;
    case "catch":
      if (room.gameMode === "hide") break; // ghosts cannot catch the hunter
      // host (AI entity), the ghost, an escaped hunter, or the victim's own touch detection may report a catch.
      // Victim self-report (id === sender, credit) is relayed so the ghost still gets the catch count.
      const victim0 = room.players.get(m.id); if (victim0 && (victim0.done || victim0.spectator)) break; // spectators cannot be caught
      const catcher0 = room.players.get(Number.isInteger(m.by) ? m.by : conn.id);
      const aiCatch = conn.id === room.hostId && !(catcher0 && catcher0.escaped); // host reporting AI entity catch
      if ((conn.id === room.hostId || me.escaped || conn.id === room.ghostId || m.id === conn.id) &&
          (aiCatch || !(catcher0 && (catcher0.formHuman || catcher0.kindPickPending)))) { // human-form / still-picking ghost can NEVER catch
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
        if (victim && !victim.escaped && !victim.done && room.gameMode !== "duel")
          sendTo(victim, { t: "respawnGun", weapon: respawnWeaponFor(room) }); // granted on respawn after caught video
        broadcast(room, { t: "catch", id: m.id, by: byId, kind: catcher ? ghostKindOf(catcher) : (Number.isInteger(m.kind) && m.kind >= 0 && m.kind <= 6 ? m.kind : 0),
          byName: String(m.byName || "實體").slice(0, 24),
          victimName: String(m.victimName || "").slice(0, 24), credit: m.credit ? 1 : 0 }, conn.id);
        if (room.gameMode === "duel" && room.duel && room.duel.phase === "play" &&
            m.id === room.duel.humanId && byId === room.duel.ghostId)
          duelEndRound(room, room.duel.ghostId, "catch"); // ghost catches the human: ghost wins the round
      }
      break;
    case "escaped": {
      if (room.gameMode === "hide") break; // no exit in hide-and-seek
      if (room.gameMode === "duel" && room.duel && room.duel.phase === "play" && conn.id === room.duel.humanId) {
        duelEndRound(room, room.duel.humanId, "escape"); // human reaches the exit: human wins the round
        break;
      }
      // v7.24 normal: escape -> spectator (through walls, invisible), never a ghost; AI ghosts remain.
      // ghost mode infection (infectMode + >2) still turns escapee into a ghost; otherwise done.
      const wasGhostAlready = me.escaped;
      if (wasGhostAlready || me.done) break;
      const infect = room.gameMode==="ghost" && room.infectMode!==false && room.players.size>2;
      if (infect) { me.escaped = true; }
      else { me.done = true; me.spectator = room.gameMode==="normal"; }
      me.formHuman = false; me.crouch=false; me.gunCode=0; me.sk=0;
      broadcast(room, { t: "escaped", id: conn.id, name: me.name, time: m.time, done: me.done ? 1 : 0, spec: me.spectator?1:0 }, conn.id);
      if (infect) startKindPick(room, conn.id);
      updateReveal(room); // v7.6: escapee may become the sole ghost (or a second one)
      if ([...room.players.values()].every(p => p.escaped || p.done))
        broadcast(room, { t: "allwin", time: Math.round((Date.now() - (room.startAt || Date.now())) / 1000) });
      break;
    }
    case "allwin":
      if (room.gameMode !== "hide" && [...room.players.values()].every(p => p.escaped || p.done))
        broadcast(room, { t: "allwin", time: m.time }, conn.id);
      break;
    case "win": // legacy client: treat as escaped, does not end the game alone
      if (room.gameMode === "hide" || me.escaped || me.done) break;
      if (room.gameMode==="ghost" && room.infectMode!==false && room.players.size>2) { me.escaped=true; startKindPick(room, conn.id); }
      else { me.done=true; me.spectator=room.gameMode==="normal"; }
      broadcast(room, { t: "escaped", id: conn.id, name: me.name, time: m.time, done: me.done?1:0, spec: me.spectator?1:0 }, conn.id);
      updateReveal(room); // v7.6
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
