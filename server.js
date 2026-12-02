"use strict";

const path = require("path");
const fs = require("fs");
const http = require("http");
const express = require("express");
const helmet = require("helmet");
const session = require("express-session");
const SQLiteStoreFactory = require("connect-sqlite3");
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");
const rateLimit = require("express-rate-limit");
const { Server } = require("socket.io");

const PORT = Number(process.env.PORT || 3000);
const SESSION_SECRET = process.env.SESSION_SECRET;
const STARTING_COINS = Math.max(100, Number(process.env.STARTING_COINS || 10000));
const ROUND_SECONDS = Math.max(15, Number(process.env.ROUND_SECONDS || 25));
const BETTING_SECONDS = Math.min(ROUND_SECONDS - 5, Math.max(5, Number(process.env.BETTING_SECONDS || 18)));

if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
  console.error("Set SESSION_SECRET to a random string of at least 32 characters. See .env.example");
  process.exit(1);
}

const dataDir = path.join(__dirname, "data");
fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, "taixiu.sqlite"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    coins INTEGER NOT NULL DEFAULT 10000 CHECK(coins >= 0),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS rounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room TEXT NOT NULL,
    dice1 INTEGER,
    dice2 INTEGER,
    dice3 INTEGER,
    total INTEGER,
    outcome TEXT CHECK(outcome IN ('TAI','XIU')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS bets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    round_id INTEGER NOT NULL REFERENCES rounds(id),
    room TEXT NOT NULL,
    choice TEXT NOT NULL CHECK(choice IN ('TAI','XIU')),
    amount INTEGER NOT NULL CHECK(amount > 0),
    won INTEGER NOT NULL DEFAULT 0,
    payout INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, round_id)
  );
  CREATE INDEX IF NOT EXISTS idx_bets_round ON bets(round_id);
  CREATE INDEX IF NOT EXISTS idx_rounds_created ON rounds(created_at);
`);

const app = express();
app.set("trust proxy", 1);
const server = http.createServer(app);
const io = new Server(server);

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "10kb" }));
app.use(express.urlencoded({ extended: false }));

const SQLiteStore = SQLiteStoreFactory(session);
const sessionMiddleware = session({
  store: new SQLiteStore({ db: "sessions.sqlite", dir: dataDir, table: "sessions" }),
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
});
app.use(sessionMiddleware);
io.engine.use(sessionMiddleware);

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
const requireAuth = (req, res, next) => {
  if (!req.session.userId) return res.status(401).json({ error: "Vui lòng đăng nhập." });
  next();
};

app.use(express.static(path.join(__dirname, "public")));

app.post("/api/register", authLimiter, async (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  if (!/^[a-zA-Z0-9_]{3,18}$/.test(username)) {
    return res.status(400).json({ error: "Tên tài khoản gồm 3–18 ký tự: chữ, số hoặc dấu gạch dưới." });
  }
  if (password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: "Mật khẩu phải dài từ 8 đến 72 ký tự." });
  }
  try {
    const hash = await bcrypt.hash(password, 12);
    const result = db.prepare("INSERT INTO users (username, password_hash, coins) VALUES (?, ?, ?)")
      .run(username, hash, STARTING_COINS);
    req.session.userId = Number(result.lastInsertRowid);
    req.session.username = username;
    res.json({ user: { id: Number(result.lastInsertRowid), username, coins: STARTING_COINS } });
  } catch (err) {
    if (String(err.code).includes("SQLITE_CONSTRAINT")) return res.status(409).json({ error: "Tên tài khoản đã được sử dụng." });
    console.error(err);
    res.status(500).json({ error: "Không thể tạo tài khoản." });
  }
});

app.post("/api/login", authLimiter, async (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  const user = db.prepare("SELECT * FROM users WHERE username = ?").get(username);
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: "Tên tài khoản hoặc mật khẩu không đúng." });
  }
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ error: "Không thể tạo phiên đăng nhập." });
    req.session.userId = user.id;
    req.session.username = user.username;
    req.session.save((saveErr) => {
      if (saveErr) return res.status(500).json({ error: "Không thể lưu phiên đăng nhập." });
      res.json({ user: { id: user.id, username: user.username, coins: user.coins } });
    });
  });
});

app.post("/api/logout", requireAuth, (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("connect.sid");
    res.json({ ok: true });
  });
});

app.get("/api/me", requireAuth, (req, res) => {
  const user = db.prepare("SELECT id, username, coins FROM users WHERE id = ?").get(req.session.userId);
  if (!user) return res.status(401).json({ error: "Tài khoản không tồn tại." });
  res.json({ user });
});

app.get("/api/leaderboard", (req, res) => {
  const rows = db.prepare("SELECT username, coins FROM users ORDER BY coins DESC, username ASC LIMIT 10").all();
  res.json({ leaderboard: rows });
});

app.get("/api/history", (req, res) => {
  const rows = db.prepare(`
    SELECT id, dice1, dice2, dice3, total, outcome, created_at
    FROM rounds WHERE outcome IS NOT NULL ORDER BY id DESC LIMIT 15
  `).all();
  res.json({ history: rows });
});

const ROOM = "san-chinh";
let currentRound = null;
let roundTimer = null;
let countdownTimer = null;

function getUser(userId) {
  return db.prepare("SELECT id, username, coins FROM users WHERE id = ?").get(userId);
}
function publicRound() {
  if (!currentRound) return null;
  return {
    id: currentRound.id,
    room: ROOM,
    status: currentRound.status,
    secondsLeft: Math.max(0, Math.ceil((currentRound.endsAt - Date.now()) / 1000)),
    bettingOpen: currentRound.status === "BETTING"
  };
}
function broadcastState() {
  io.to(ROOM).emit("round:state", publicRound());
}
function startRound() {
  const created = db.prepare("INSERT INTO rounds (room, dice1, dice2, dice3, total, outcome) VALUES (?, NULL, NULL, NULL, NULL, NULL)").run(ROOM);
  const id = Number(created.lastInsertRowid);
  currentRound = {
    id,
    status: "BETTING",
    startsAt: Date.now(),
    bettingEndsAt: Date.now() + BETTING_SECONDS * 1000,
    endsAt: Date.now() + ROUND_SECONDS * 1000
  };
  io.to(ROOM).emit("round:new", publicRound());
  broadcastState();

  clearInterval(countdownTimer);
  countdownTimer = setInterval(() => {
    if (!currentRound) return;
    io.to(ROOM).emit("round:tick", publicRound());
    if (currentRound.status === "BETTING" && Date.now() >= currentRound.bettingEndsAt) {
      currentRound.status = "LOCKED";
      io.to(ROOM).emit("round:locked", { roundId: currentRound.id });
      broadcastState();
    }
  }, 1000);

  clearTimeout(roundTimer);
  roundTimer = setTimeout(resolveRound, ROUND_SECONDS * 1000);
}
const updateRoundResult = db.prepare("UPDATE rounds SET dice1 = ?, dice2 = ?, dice3 = ?, total = ?, outcome = ? WHERE id = ?");
const updateCoins = db.prepare("UPDATE users SET coins = coins + ? WHERE id = ?");
const settleBet = db.prepare("UPDATE bets SET won = ?, payout = ? WHERE id = ?");
const settleRound = db.transaction((dice, total, outcome, roundId) => {
  updateRoundResult.run(dice[0], dice[1], dice[2], total, outcome, roundId);
  const bets = db.prepare("SELECT * FROM bets WHERE round_id = ?").all(roundId);
  for (const bet of bets) {
    const won = bet.choice === outcome;
    // A winning bet returns stake plus an equal virtual-coin reward.
    const payout = won ? bet.amount * 2 : 0;
    if (payout) updateCoins.run(payout, bet.user_id);
    settleBet.run(won ? 1 : 0, payout, bet.id);
  }
  return { bets };
});
function resolveRound() {
  if (!currentRound || currentRound.status === "RESOLVED") return;
  currentRound.status = "RESOLVED";
  const dice = [1, 2, 3].map(() => Math.floor(Math.random() * 6) + 1);
  const total = dice.reduce((a, b) => a + b, 0);
  // Standard simplified rule: 4–10 = Xỉu, 11–17 = Tài.
  // Triple results are treated as their total's side in this casual demo.
  const outcome = total >= 11 ? "TAI" : "XIU";
  const settlement = settleRound(dice, total, outcome, currentRound.id);
  const result = { roundId: currentRound.id, dice, total, outcome, playersSettled: settlement.bets.length };
  io.to(ROOM).emit("round:result", result);
  for (const bet of settlement.bets) {
    const user = getUser(bet.user_id);
    io.to(`user:${bet.user_id}`).emit("wallet:update", { coins: user ? user.coins : 0 });
  }
  broadcastLeaderboard();
  clearInterval(countdownTimer);
  setTimeout(startRound, 5000);
}
function broadcastLeaderboard() {
  const leaderboard = db.prepare("SELECT username, coins FROM users ORDER BY coins DESC, username ASC LIMIT 10").all();
  io.to(ROOM).emit("leaderboard:update", leaderboard);
}

const placeBetTransaction = db.transaction((userId, roundId, choice, amount) => {
  const user = getUser(userId);
  if (!user) throw new Error("Tài khoản không tồn tại.");
  if (user.coins < amount) throw new Error("Bạn không đủ xu.");
  const bet = db.prepare("INSERT INTO bets (user_id, round_id, room, choice, amount) VALUES (?, ?, ?, ?, ?)")
    .run(userId, roundId, ROOM, choice, amount);
  updateCoins.run(-amount, userId);
  return { betId: Number(bet.lastInsertRowid), coins: user.coins - amount };
});

io.on("connection", (socket) => {
  const userId = socket.request.session?.userId;
  if (!userId) {
    socket.disconnect(true);
    return;
  }
  const user = getUser(userId);
  if (!user) {
    socket.disconnect(true);
    return;
  }

  socket.join(ROOM);
  socket.join(`user:${userId}`);
  socket.emit("wallet:update", { coins: user.coins });
  socket.emit("round:state", publicRound());
  socket.emit("leaderboard:update", db.prepare("SELECT username, coins FROM users ORDER BY coins DESC LIMIT 10").all());

  socket.on("bet:place", (payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    try {
      if (!currentRound || currentRound.status !== "BETTING" || Date.now() >= currentRound.bettingEndsAt) {
        throw new Error("Đã hết thời gian đặt xu cho phiên này.");
      }
      const choice = String(payload?.choice || "").toUpperCase();
      const amount = Number(payload?.amount);
      if (!["TAI", "XIU"].includes(choice)) throw new Error("Lựa chọn không hợp lệ.");
      if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000) throw new Error("Mức cược phải từ 1 đến 1.000.000 xu.");
      const existing = db.prepare("SELECT id FROM bets WHERE user_id = ? AND round_id = ?").get(userId, currentRound.id);
      if (existing) throw new Error("Bạn đã đặt xu trong phiên này rồi.");
      const result = placeBetTransaction(userId, currentRound.id, choice, amount);
      reply({ ok: true, coins: result.coins });
      io.to(`user:${userId}`).emit("wallet:update", { coins: result.coins });
      io.to(ROOM).emit("room:activity", { username: user.username, message: `đã tham gia phiên ${currentRound.id}` });
    } catch (err) {
      reply({ ok: false, error: err.message || "Không thể đặt xu." });
    }
  });
});

app.get("/api/room", requireAuth, (req, res) => {
  res.json({ room: ROOM, round: publicRound(), bettingSeconds: BETTING_SECONDS });
});

server.listen(PORT, () => {
  console.log(`Tai Xiu server running at http://localhost:${PORT}`);
  if (!currentRound) startRound();
});

process.on("SIGINT", () => {
  clearInterval(countdownTimer);
  clearTimeout(roundTimer);
  db.close();
  process.exit(0);
});
