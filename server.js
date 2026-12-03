const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const SESSION_SECRET = process.env.SESSION_SECRET;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

if (!DATABASE_URL) throw new Error("Missing DATABASE_URL");
if (!SESSION_SECRET || SESSION_SECRET.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
if (!ADMIN_USERNAME || !ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) {
  throw new Error("Set ADMIN_USERNAME and ADMIN_PASSWORD (at least 12 characters)");
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false }
});

app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "20kb" }));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  store: new PgSession({ pool, tableName: "user_sessions", createTableIfMissing: true }),
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", maxAge: 7*24*60*60*1000 }
}));
app.use("/api", rateLimit({ windowMs: 60*1000, limit: 120, standardHeaders: "draft-7", legacyHeaders: false }));

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      username VARCHAR(24) UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role VARCHAR(10) NOT NULL DEFAULT 'player' CHECK (role IN ('player','admin')),
      coins BIGINT NOT NULL DEFAULT 0 CHECK (coins >= 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS daily_checkins (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      checkin_date DATE NOT NULL,
      streak_day INTEGER NOT NULL,
      reward BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(user_id, checkin_date)
    );
    CREATE INDEX IF NOT EXISTS daily_checkins_user_date_idx ON daily_checkins(user_id, checkin_date DESC);
    CREATE TABLE IF NOT EXISTS credit_logs (
      id BIGSERIAL PRIMARY KEY,
      admin_id BIGINT NOT NULL REFERENCES users(id),
      user_id BIGINT NOT NULL REFERENCES users(id),
      amount BIGINT NOT NULL,
      balance_after BIGINT NOT NULL,
      note VARCHAR(200) NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS game_logs (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      game VARCHAR(40) NOT NULL,
      stake BIGINT NOT NULL,
      result VARCHAR(100) NOT NULL,
      change_amount BIGINT NOT NULL,
      balance_after BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS card_orders (
      id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id),
      provider VARCHAR(20) NOT NULL CHECK (provider IN ('Viettel','VinaPhone','MobiFone')),
      denomination INTEGER NOT NULL CHECK (denomination IN (10000,20000,50000,100000,200000,500000)),
      quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 10), contact VARCHAR(80) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','delivered','cancelled')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS credit_requests (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      request_type VARCHAR(12) NOT NULL CHECK (request_type IN ('claim','return')),
      amount BIGINT NOT NULL CHECK (amount > 0),
      note VARCHAR(200) NOT NULL DEFAULT '',
      status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      reviewed_by BIGINT REFERENCES users(id),
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_locked BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS game_rooms (id BIGSERIAL PRIMARY KEY,name VARCHAR(60) NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS room_rounds (id BIGSERIAL PRIMARY KEY,room_id BIGINT NOT NULL REFERENCES game_rooms(id),status VARCHAR(12) NOT NULL DEFAULT 'betting' CHECK(status IN ('betting','settled')),starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),ends_at TIMESTAMPTZ NOT NULL,dice JSONB,total INTEGER,outcome VARCHAR(3),settled_at TIMESTAMPTZ);
    CREATE INDEX IF NOT EXISTS room_rounds_room_id_id_idx ON room_rounds(room_id,id DESC);
    CREATE TABLE IF NOT EXISTS room_bets (id BIGSERIAL PRIMARY KEY,round_id BIGINT NOT NULL REFERENCES room_rounds(id),user_id BIGINT NOT NULL REFERENCES users(id),choice VARCHAR(3) NOT NULL CHECK(choice IN ('tai','xiu')),stake BIGINT NOT NULL CHECK(stake>0),created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),UNIQUE(round_id,user_id));
    INSERT INTO game_rooms(name) SELECT 'Phòng Tài Xỉu chung' WHERE NOT EXISTS (SELECT 1 FROM game_rooms);  `);
  const admin = await pool.query("SELECT id FROM users WHERE username=$1", [ADMIN_USERNAME]);
  const hash = await bcrypt.hash(ADMIN_PASSWORD, 12);
  if (admin.rowCount) {
    await pool.query("UPDATE users SET role='admin', password_hash=$1 WHERE username=$2", [hash, ADMIN_USERNAME]);
  } else {
    await pool.query("INSERT INTO users(username,password_hash,role,coins) VALUES($1,$2,'admin',0)", [ADMIN_USERNAME, hash]);
  }
}
const cleanUser = u => ({ id: Number(u.id), username: u.username, role: u.role, coins: Number(u.coins), is_locked: Boolean(u.is_locked) });
async function auth(req,res,next){ if(!req.session.user) return res.status(401).json({error:"Vui lòng đăng nhập"}); try{const q=await pool.query("SELECT is_locked FROM users WHERE id=$1",[req.session.user.id]);if(!q.rowCount||q.rows[0].is_locked)return res.status(403).json({error:"Tài khoản đã bị khóa"});next();}catch(e){res.status(500).json({error:"Không thể xác minh tài khoản"});} }
function admin(req,res,next){ if(!req.session.user || req.session.user.role!=="admin") return res.status(403).json({error:"Chỉ Admin được phép"}); next(); }
function validUsername(s){ return typeof s==="string" && /^[a-zA-Z0-9_]{4,24}$/.test(s); }

app.post("/api/register", async (req,res) => {
  const {username,password} = req.body || {};
  if(!validUsername(username)) return res.status(400).json({error:"Tên tài khoản gồm 4-24 ký tự chữ, số hoặc _"});
  if(typeof password!=="string" || password.length<8 || password.length>72) return res.status(400).json({error:"Mật khẩu phải từ 8 đến 72 ký tự"});
  try {
    const hash=await bcrypt.hash(password,12);
    const q=await pool.query("INSERT INTO users(username,password_hash,coins,role) VALUES($1,$2,0,'player') RETURNING id,username,role,coins",[username,hash]);
    req.session.user=cleanUser(q.rows[0]);
    res.json({user:req.session.user,message:"Đăng ký thành công. Tài khoản đang có 0 xu và chờ Admin cấp xu."});
  } catch(e){ if(e.code==="23505") return res.status(409).json({error:"Tên tài khoản đã tồn tại"}); console.error(e); res.status(500).json({error:"Không thể đăng ký lúc này"}); }
});
app.post("/api/login", async (req,res)=>{
  const {username,password}=req.body||{};
  if(typeof username!=="string" || typeof password!=="string") return res.status(400).json({error:"Thiếu tài khoản hoặc mật khẩu"});
  try {
    const q=await pool.query("SELECT * FROM users WHERE username=$1",[username]);
    if(!q.rowCount || !(await bcrypt.compare(password,q.rows[0].password_hash))) return res.status(401).json({error:"Sai tài khoản hoặc mật khẩu"});
    if(q.rows[0].is_locked) return res.status(403).json({error:"Tài khoản đã bị khóa. Vui lòng liên hệ Admin."});
    req.session.regenerate(err=>{
      if(err) return res.status(500).json({error:"Không thể tạo phiên đăng nhập"});
      req.session.user=cleanUser(q.rows[0]);
      req.session.save(e=> e ? res.status(500).json({error:"Lỗi phiên đăng nhập"}) : res.json({user:req.session.user}));
    });
  } catch(e){ console.error(e); res.status(500).json({error:"Lỗi máy chủ"}); }
});
app.post("/api/logout",(req,res)=>req.session.destroy(()=>res.json({ok:true})));
app.get("/api/me",auth,async(req,res)=>{
  const q=await pool.query("SELECT id,username,role,coins,is_locked FROM users WHERE id=$1",[req.session.user.id]);
  if(!q.rowCount){req.session.destroy(()=>{});return res.status(401).json({error:"Tài khoản không tồn tại"});}
  req.session.user=cleanUser(q.rows[0]); res.json({user:req.session.user});
});
// Daily login reward: once per Vietnam calendar day, paid as internal virtual points.
app.get("/api/checkin",auth,async(req,res)=>{
  try{
    const q=await pool.query(`
      WITH today AS (SELECT (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS d),
      last_days AS (
        SELECT checkin_date, streak_day, reward FROM daily_checkins
        WHERE user_id=$1 ORDER BY checkin_date DESC LIMIT 30
      )
      SELECT
        EXISTS(SELECT 1 FROM daily_checkins,today WHERE user_id=$1 AND checkin_date=today.d) AS checked_today,
        COALESCE((SELECT streak_day FROM last_days WHERE checkin_date=(SELECT d FROM today)),0) AS today_streak,
        COALESCE((SELECT streak_day FROM last_days WHERE checkin_date=(SELECT d-1 FROM today)),0) AS previous_streak,
        (SELECT reward FROM last_days ORDER BY checkin_date DESC LIMIT 1) AS last_reward,
        (SELECT coins FROM users WHERE id=$1) AS balance
    `,[req.session.user.id]);
    const x=q.rows[0];
    const streak=x.checked_today?Number(x.today_streak):Number(x.previous_streak);
    res.json({checkedToday:x.checked_today,streak,balance:Number(x.balance),lastReward:x.last_reward===null?null:Number(x.last_reward),rewards:[2,6,10,18,28,38,68]});
  }catch(e){console.error(e);res.status(500).json({error:"Không tải được trạng thái điểm danh"});}
});
app.post("/api/checkin",auth,async(req,res)=>{
  const c=await pool.connect();
  try{
    await c.query("BEGIN");
    const day=await c.query("SELECT (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS d");
    const today=day.rows[0].d;
    const prev=await c.query("SELECT checkin_date,streak_day FROM daily_checkins WHERE user_id=$1 ORDER BY checkin_date DESC LIMIT 1 FOR UPDATE",[req.session.user.id]);
    const prevDate=prev.rowCount?prev.rows[0].checkin_date:null;
    const yesterday=await c.query("SELECT ($1::date - 1) AS d",[today]);
    const streak=prevDate&&String(prevDate).slice(0,10)===String(yesterday.rows[0].d).slice(0,10)?(Number(prev.rows[0].streak_day)%7)+1:1;
    const rewards=[2,6,10,18,28,38,68],reward=rewards[streak-1];
    const inserted=await c.query("INSERT INTO daily_checkins(user_id,checkin_date,streak_day,reward) VALUES($1,$2,$3,$4) ON CONFLICT(user_id,checkin_date) DO NOTHING RETURNING id",[req.session.user.id,today,streak,reward]);
    if(!inserted.rowCount)throw Error("Hôm nay bạn đã điểm danh rồi, ngày mai quay lại nhé!");
    const updated=await c.query("UPDATE users SET coins=coins+$1 WHERE id=$2 RETURNING coins",[reward,req.session.user.id]);
    await c.query("INSERT INTO credit_logs(admin_id,user_id,amount,balance_after,note) VALUES($1,$2,$3,$4,$5)",[req.session.user.id,req.session.user.id,reward,Number(updated.rows[0].coins),"Thưởng điểm danh ngày "+String(today)]);
    await c.query("COMMIT");
    req.session.user.coins=Number(updated.rows[0].coins);
    res.json({ok:true,reward,streak,balance:Number(updated.rows[0].coins),checkedToday:true});
  }catch(e){
    await c.query("ROLLBACK");
    res.status(400).json({error:e.message});
  }finally{c.release();}
});
app.get("/api/leaderboard",auth,async(req,res)=>{
  const q=await pool.query("SELECT username,coins FROM users WHERE role='player' ORDER BY coins DESC, created_at ASC LIMIT 20");
  res.json({items:q.rows.map(x=>({username:x.username,coins:Number(x.coins)}))});
});
app.get("/api/history",auth,async(req,res)=>{
  const q=await pool.query("SELECT game,stake,result,change_amount,balance_after,created_at FROM game_logs WHERE user_id=$1 ORDER BY id DESC LIMIT 30",[req.session.user.id]);
  res.json({items:q.rows.map(x=>({...x,stake:Number(x.stake),change_amount:Number(x.change_amount),balance_after:Number(x.balance_after)}))});
});
app.get("/api/admin/users",admin,async(req,res)=>{
  const q=await pool.query("SELECT id,username,coins,is_locked,created_at FROM users WHERE role='player' ORDER BY created_at DESC LIMIT 300");
  res.json({items:q.rows.map(x=>({...x,id:Number(x.id),coins:Number(x.coins)}))});
});
app.post("/api/admin/users/:id/lock",admin,async(req,res)=>{
 const id=Number(req.params.id),locked=Boolean(req.body.locked);
 if(!Number.isSafeInteger(id))return res.status(400).json({error:"Tài khoản không hợp lệ"});
 const q=await pool.query("UPDATE users SET is_locked=$1 WHERE id=$2 AND role=$3 RETURNING id,is_locked",[locked,id,"player"]);
 if(!q.rowCount)return res.status(404).json({error:"Không tìm thấy người chơi"});
 res.json({ok:true,is_locked:q.rows[0].is_locked});
});
app.post("/api/admin/credits",admin,async(req,res)=>{
  const userId=Number(req.body.userId), amount=Number(req.body.amount), note=String(req.body.note||"").slice(0,200);
  if(!Number.isSafeInteger(userId)||!Number.isSafeInteger(amount)||amount===0||Math.abs(amount)>1000000000) return res.status(400).json({error:"Số xu hoặc tài khoản không hợp lệ"});
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const q=await client.query("SELECT id,coins FROM users WHERE id=$1 AND role='player' FOR UPDATE",[userId]);
    if(!q.rowCount) throw new Error("Không tìm thấy người chơi");
    const next=Number(q.rows[0].coins)+amount;
    if(next<0) throw new Error("Số dư không thể âm");
    await client.query("UPDATE users SET coins=$1 WHERE id=$2",[next,userId]);
    await client.query("INSERT INTO credit_logs(admin_id,user_id,amount,balance_after,note) VALUES($1,$2,$3,$4,$5)",[req.session.user.id,userId,amount,next,note]);
    await client.query("COMMIT");
    res.json({ok:true,balance:next});
  } catch(e){ await client.query("ROLLBACK"); res.status(400).json({error:e.message}); }
  finally {client.release();}
});
app.get("/api/admin/logs",admin,async(req,res)=>{
  const q=await pool.query(`SELECT l.amount,l.balance_after,l.note,l.created_at,u.username AS player,a.username AS admin
    FROM credit_logs l JOIN users u ON u.id=l.user_id JOIN users a ON a.id=l.admin_id ORDER BY l.id DESC LIMIT 100`);
  res.json({items:q.rows.map(x=>({...x,amount:Number(x.amount),balance_after:Number(x.balance_after)}))});
});

// Virtual point requests only: no payments or cash conversion.
app.post("/api/credit-requests",auth,async(req,res)=>{
  const type=req.body.requestType, amount=Number(req.body.amount), note=String(req.body.note||"").slice(0,200);
  if(!["claim","return"].includes(type)||!Number.isSafeInteger(amount)||amount<1||amount>1000000) return res.status(400).json({error:"Loại yêu cầu hoặc số xu không hợp lệ"});
  try {
    const q=await pool.query("INSERT INTO credit_requests(user_id,request_type,amount,note) VALUES($1,$2,$3,$4) RETURNING id,request_type,amount,note,status,created_at",[req.session.user.id,type,amount,note]);
    res.json({item:{...q.rows[0],amount:Number(q.rows[0].amount)}});
  } catch(e){console.error(e);res.status(500).json({error:"Không thể gửi yêu cầu"});}
});
app.get("/api/credit-requests",auth,async(req,res)=>{
  const q=await pool.query("SELECT id,request_type,amount,note,status,created_at,reviewed_at FROM credit_requests WHERE user_id=$1 ORDER BY id DESC LIMIT 50",[req.session.user.id]);
  res.json({items:q.rows.map(x=>({...x,id:Number(x.id),amount:Number(x.amount)}))});
});
app.get("/api/admin/credit-requests",admin,async(req,res)=>{
  const q=await pool.query("SELECT r.id,r.request_type,r.amount,r.note,r.status,r.created_at,u.username FROM credit_requests r JOIN users u ON u.id=r.user_id ORDER BY CASE WHEN r.status='pending' THEN 0 ELSE 1 END,r.id DESC LIMIT 200");
  res.json({items:q.rows.map(x=>({...x,id:Number(x.id),amount:Number(x.amount)}))});
});
app.post("/api/admin/credit-requests/:id/review",admin,async(req,res)=>{
  const id=Number(req.params.id), action=req.body.action;
  if(!Number.isSafeInteger(id)||!["approve","reject"].includes(action)) return res.status(400).json({error:"Yêu cầu không hợp lệ"});
  const c=await pool.connect();
  try{
    await c.query("BEGIN");
    const rq=await c.query("SELECT * FROM credit_requests WHERE id=$1 FOR UPDATE",[id]);
    if(!rq.rowCount) throw Error("Không tìm thấy yêu cầu");
    const r=rq.rows[0]; if(r.status!=="pending") throw Error("Yêu cầu đã được xử lý");
    if(action==="approve"){
      const uq=await c.query("SELECT id,coins FROM users WHERE id=$1 AND role='player' FOR UPDATE",[r.user_id]);
      if(!uq.rowCount) throw Error("Không tìm thấy người chơi");
      const delta=r.request_type==="claim"?Number(r.amount):-Number(r.amount), balance=Number(uq.rows[0].coins)+delta;
      if(balance<0) throw Error("Người chơi không đủ xu để trả về hệ thống");
      await c.query("UPDATE users SET coins=$1 WHERE id=$2",[balance,r.user_id]);
      await c.query("INSERT INTO credit_logs(admin_id,user_id,amount,balance_after,note) VALUES($1,$2,$3,$4,$5)",[req.session.user.id,r.user_id,delta,balance,"Duyệt yêu cầu xu #"+id]);
    }
    await c.query("UPDATE credit_requests SET status=$1,reviewed_by=$2,reviewed_at=NOW() WHERE id=$3",[action==="approve"?"approved":"rejected",req.session.user.id,id]);
    await c.query("COMMIT"); res.json({ok:true});
  }catch(e){await c.query("ROLLBACK");res.status(400).json({error:e.message});}finally{c.release();}
});
// Đơn đặt thẻ điện thoại, tách biệt hoàn toàn khỏi ví xu.
app.post("/api/card-orders",auth,async(req,res)=>{
 const provider=req.body.provider,denomination=Number(req.body.denomination),quantity=Number(req.body.quantity),contact=String(req.body.contact||"").trim().slice(0,80);
 if(!["Viettel","VinaPhone","MobiFone"].includes(provider)||![10000,20000,50000,100000,200000,500000].includes(denomination)||!Number.isSafeInteger(quantity)||quantity<1||quantity>10||contact.length<4)return res.status(400).json({error:"Thông tin đặt thẻ chưa hợp lệ."});
 try{const q=await pool.query("INSERT INTO card_orders(user_id,provider,denomination,quantity,contact) VALUES($1,$2,$3,$4,$5) RETURNING id,status,created_at",[req.session.user.id,provider,denomination,quantity,contact]);res.json({item:q.rows[0]});}catch(e){console.error(e);res.status(500).json({error:"Không thể tạo đơn đặt thẻ."});}
});
app.get("/api/card-orders",auth,async(req,res)=>{const q=await pool.query("SELECT id,provider,denomination,quantity,status,created_at FROM card_orders WHERE user_id=$1 ORDER BY id DESC LIMIT 30",[req.session.user.id]);res.json({items:q.rows.map(x=>({...x,id:Number(x.id),denomination:Number(x.denomination),quantity:Number(x.quantity)}))});});
app.get("/api/admin/card-orders",admin,async(req,res)=>{const q=await pool.query("SELECT o.id,o.provider,o.denomination,o.quantity,o.contact,o.status,u.username FROM card_orders o JOIN users u ON u.id=o.user_id ORDER BY CASE WHEN o.status='pending' THEN 0 ELSE 1 END,o.id DESC LIMIT 200");res.json({items:q.rows.map(x=>({...x,id:Number(x.id),denomination:Number(x.denomination),quantity:Number(x.quantity)}))});});
app.post("/api/admin/card-orders/:id/status",admin,async(req,res)=>{const id=Number(req.params.id),status=req.body.status;if(!Number.isSafeInteger(id)||!["confirmed","delivered","cancelled"].includes(status))return res.status(400).json({error:"Trạng thái không hợp lệ."});const q=await pool.query("UPDATE card_orders SET status=$1 WHERE id=$2 RETURNING id,status",[status,id]);if(!q.rowCount)return res.status(404).json({error:"Không tìm thấy đơn."});res.json({ok:true,item:q.rows[0]});});
// Chỉ dùng xu ảo trong hệ thống, không có nạp/rút hay quy đổi tiền thật.
app.post("/api/games/taixiu",auth,async(req,res)=>{
  const stake=Number(req.body.stake), choice=req.body.choice;
  if(!Number.isSafeInteger(stake)||stake<1||stake>1000000||!["tai","xiu"].includes(choice)) return res.status(400).json({error:"Mức xu hoặc lựa chọn không hợp lệ"});
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const q=await client.query("SELECT coins FROM users WHERE id=$1 FOR UPDATE",[req.session.user.id]);
    if(!q.rowCount || Number(q.rows[0].coins)<stake) throw new Error("Không đủ xu. Hãy liên hệ Admin để được cấp xu.");
    const dice=[1,2,3].map(()=>crypto.randomInt(1,7)), total=dice.reduce((a,b)=>a+b,0);
    const outcome=total>=11?"tai":"xiu", win=outcome===choice, change=win?stake:-stake, balance=Number(q.rows[0].coins)+change;
    await client.query("UPDATE users SET coins=$1 WHERE id=$2",[balance,req.session.user.id]);
    await client.query("INSERT INTO game_logs(user_id,game,stake,result,change_amount,balance_after) VALUES($1,'Tài Xỉu',$2,$3,$4,$5)",[req.session.user.id,stake,`${dice.join(" - ")} (${total}) · ${outcome.toUpperCase()}`,change,balance]);
    await client.query("COMMIT");
    req.session.user.coins=balance;
    res.json({dice,total,outcome,win,change,balance});
  } catch(e){await client.query("ROLLBACK");res.status(400).json({error:e.message});}
  finally{client.release();}
});

// Multiplayer room: server owns the timer, dice and payout.
async function getOrCreateRoomRound(client,roomId){
  await client.query("SELECT pg_advisory_xact_lock($1)",[Number(roomId)]);
  const q=await client.query("SELECT * FROM room_rounds WHERE room_id=$1 ORDER BY id DESC LIMIT 1 FOR UPDATE",[roomId]);
  let round=q.rows[0];
  if(!round || (round.status==="settled" && Date.now()-new Date(round.settled_at).getTime()>3000)){
    const ins=await client.query("INSERT INTO room_rounds(room_id,ends_at) VALUES($1,NOW()+INTERVAL '20 seconds') RETURNING *",[roomId]);
    round=ins.rows[0];
  }
  if(round.status==="betting" && new Date(round.ends_at).getTime()<=Date.now()){
    const dice=[crypto.randomInt(1,7),crypto.randomInt(1,7),crypto.randomInt(1,7)],total=dice.reduce((a,b)=>a+b,0),outcome=total>=11?"tai":"xiu";
    const bets=await client.query("SELECT user_id,stake,choice FROM room_bets WHERE round_id=$1",[round.id]);
    for(const bet of bets.rows){if(bet.choice===outcome){await client.query("UPDATE users SET coins=coins+$1 WHERE id=$2",[Number(bet.stake)*2,bet.user_id]);}}
    const done=await client.query("UPDATE room_rounds SET status='settled',dice=$1,total=$2,outcome=$3,settled_at=NOW() WHERE id=$4 RETURNING *",[JSON.stringify(dice),total,outcome,round.id]);
    round=done.rows[0];
  }
  return round;
}
app.get("/api/rooms",auth,async(req,res)=>{
  const q=await pool.query("SELECT id,name FROM game_rooms ORDER BY id");
  res.json({items:q.rows.map(x=>({...x,id:Number(x.id)}))});
});
app.get("/api/rooms/:id/state",auth,async(req,res)=>{
  const roomId=Number(req.params.id);if(!Number.isSafeInteger(roomId))return res.status(400).json({error:"Phòng không hợp lệ"});
  const c=await pool.connect();
  try{
    await c.query("BEGIN");
    const room=await c.query("SELECT id,name FROM game_rooms WHERE id=$1",[roomId]);if(!room.rowCount)throw Error("Không tìm thấy phòng");
    const round=await getOrCreateRoomRound(c,roomId);
    const count=await c.query("SELECT COUNT(*)::int AS count FROM room_bets WHERE round_id=$1",[round.id]);
    const wallet=await c.query("SELECT coins FROM users WHERE id=$1",[req.session.user.id]);
    const myBet=await c.query("SELECT choice,stake FROM room_bets WHERE round_id=$1 AND user_id=$2",[round.id,req.session.user.id]);
    const history=await c.query("SELECT id,total,outcome,dice,settled_at FROM room_rounds WHERE room_id=$1 AND status='settled' ORDER BY id DESC LIMIT 8",[roomId]);
    await c.query("COMMIT");
    res.json({room:room.rows[0],round:{id:Number(round.id),status:round.status,endsAt:round.ends_at,secondsLeft:Math.max(0,Math.ceil((new Date(round.ends_at).getTime()-Date.now())/1000)),dice:round.dice,total:round.total,outcome:round.outcome,betCount:count.rows[0].count,balance:Number(wallet.rows[0].coins),myBet:myBet.rows[0]||null},history:history.rows.map(x=>({...x,id:Number(x.id)}))});
  }catch(e){await c.query("ROLLBACK");res.status(400).json({error:e.message});}finally{c.release();}
});
app.post("/api/rooms/:id/bet",auth,async(req,res)=>{
  const roomId=Number(req.params.id),stake=Number(req.body.stake),choice=req.body.choice;
  if(!Number.isSafeInteger(roomId)||!Number.isSafeInteger(stake)||stake<1||stake>1000000||!["tai","xiu"].includes(choice))return res.status(400).json({error:"Mức xu hoặc cửa chọn không hợp lệ"});
  const c=await pool.connect();
  try{
    await c.query("BEGIN");
    const round=await getOrCreateRoomRound(c,roomId);
    if(round.status!=="betting"||new Date(round.ends_at).getTime()<=Date.now())throw Error("Đã hết thời gian đặt xu, chờ ván sau");
    const u=await c.query("SELECT coins FROM users WHERE id=$1 FOR UPDATE",[req.session.user.id]);if(!u.rowCount||Number(u.rows[0].coins)<stake)throw Error("Không đủ xu ảo");
    await c.query("INSERT INTO room_bets(round_id,user_id,choice,stake) VALUES($1,$2,$3,$4)",[round.id,req.session.user.id,choice,stake]);
    const balance=Number(u.rows[0].coins)-stake;
    await c.query("UPDATE users SET coins=$1 WHERE id=$2",[balance,req.session.user.id]);
    await c.query("INSERT INTO game_logs(user_id,game,stake,result,change_amount,balance_after) VALUES($1,'Tài Xỉu phòng chung',$2,$3,$4,$5)",[req.session.user.id,stake,"Đặt "+choice.toUpperCase(),-stake,balance]);
    await c.query("COMMIT");res.json({ok:true,balance});
  }catch(e){await c.query("ROLLBACK");res.status(400).json({error:e.code==="23505"?"Bạn đã đặt cửa trong ván này":e.message});}finally{c.release();}
});
app.use(express.static(path.join(__dirname,"public")));
app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
initDb().then(()=>app.listen(PORT,()=>console.log(`LLWIN running on ${PORT}`))).catch(e=>{console.error(e);process.exit(1);});
