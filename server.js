// 共寫史書 — backend. Zero dependencies, Node >= 18.
// All rules (ink, 5s cooldown, year advance, leaderboard) are enforced here,
// never trusted from the frontend. No secrets are shipped to the browser.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "db.json");
const PUBLIC_DIR = path.join(__dirname, "docs");

const RULES = {
  inkStart: 65,        // 初始墨水滿格 65
  inkMax: 65,          // 墨水上限 65
  inkCostPerChar: 1,
  cooldownMs: 5000,    // 落筆後冷卻 5 秒
  inkRegenMs: 1800,    // 墨水每 1.8 秒回 1 點，約 2 分鐘回滿 65
  charsPerYear: 100,   // 一個國家每 100 字，年份 +1
  promoInkBonus: 10,   // 每日宣傳 +10 墨水（上限 65）
  promoMinChars: 10,   // 寫滿 10 字才能宣傳
  maxSentenceChars: 50, // 一次落筆一句，上限 50 字
  guestInkMax: 30,     // 訪客史官墨水上限 30（正式帳號 65）
};
const PRESET_COUNTRIES = ["天衡帝國", "霧海聯邦", "熾炎聯邦", "蒼瀾王國", "玄霜公國", "赤砂汗國", "青冥共和國", "星隕帝國", "潮汐群島", "嶽山王朝", "幽蘭公國", "鐵壁聯邦", "流火王國", "雪原部落聯盟", "珊瑚海國", "暮光帝國", "風暴公國", "玉京王朝", "荒原汗國", "雲海仙國"];
const LEGACY_REAL_COUNTRIES = ["台灣","中國","日本","韓國","美國","英國","法國","德國","印度","越南","泰國","菲律賓","印尼","馬來西亞","新加坡","香港","澳門","加拿大","澳洲","巴西"];
const BANNED = ["http://","https://","www."]; // 史書裡不放網址，宣傳走宣傳欄
const isRealCountry = name => LEGACY_REAL_COUNTRIES.includes(String(name||"").trim()) || String(name||"").trim().startsWith("__");

// ---------- storage ----------
// Two modes:
// 1) Supabase (recommended for free hosting): set SUPABASE_URL +
//    SUPABASE_SERVICE_KEY in the backend's env. The whole state is one
//    jsonb row in table gongxie_store. The service key lives ONLY in
//    backend env vars, never in the frontend or the repo.
// 2) Local file data/db.json (default, for local runs / paid disk).
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || "";
const USE_SUPABASE = !!(SUPABASE_URL && SUPABASE_KEY);
const emptyDb = () => ({ users: {}, sessions: {}, entries: [], countries: {}, edicts: {}, seq: 0, announcements: [], suggestions: [], academies: {}, boss: null });
let db = emptyDb();
let saveTimer = null;
let saveChain = Promise.resolve();
function supabaseHeaders(extra = {}) {
  // Legacy service_role keys are JWTs (apikey + Bearer). New sb_secret_ keys
  // go in the apikey header only.
  const h = { apikey: SUPABASE_KEY, "Content-Type": "application/json", ...extra };
  if (!SUPABASE_KEY.startsWith("sb_")) h.Authorization = "Bearer " + SUPABASE_KEY;
  return h;
}
async function loadRemoteDb() {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/gongxie_store?id=eq.main&select=data`, { headers: supabaseHeaders() });
  if (!r.ok) throw new Error("Supabase load failed: " + r.status + " " + (await r.text()));
  const rows = await r.json();
  return rows[0]?.data || emptyDb();
}
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (USE_SUPABASE) {
      const snapshot = JSON.stringify(db);
      saveChain = saveChain.then(async () => {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/gongxie_store`, {
          method: "POST",
          headers: supabaseHeaders({ Prefer: "resolution=merge-duplicates" }),
          body: JSON.stringify({ id: "main", data: JSON.parse(snapshot), updated_at: new Date().toISOString() }),
        });
        if (!r.ok) console.error("Supabase save failed:", r.status, await r.text());
      }).catch(e => console.error("Supabase save error:", e.message));
    } else {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = DB_FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, DB_FILE);
    }
  }, USE_SUPABASE ? 300 : 50);
}
async function initDb() {
  if (USE_SUPABASE) {
    db = await loadRemoteDb();
    console.log("storage: Supabase");
  } else {
    try { db = JSON.parse(fs.readFileSync(DB_FILE, "utf8")); }
    catch { db = emptyDb(); }
    console.log("storage: local file", DB_FILE);
  }
  if (!db.fictionalV2) { // 真實國家 -> 架空國度遷移（只跑一次）
    const legacy = new Set(LEGACY_REAL_COUNTRIES);
    db.entries = db.entries.filter(e => !legacy.has(e.country));
    for (const n of legacy) { delete db.countries[n]; delete db.edicts[n]; }
    for (const u of Object.values(db.users)) {
      if (legacy.has(u.country)) u.country = PRESET_COUNTRIES[0];
      u.totalChars = db.entries.filter(e => e.username === u.username && !e.hidden).length;
    }
    for (const n of PRESET_COUNTRIES) { // 校正舊版誤建的架空國度
      if (db.countries[n]) { db.countries[n].startYear = 1;
        db.entries = db.entries.filter(e => !(e.country === n && e.system)); }
    }
    db.fictionalV2 = true;
  }
  // 每次啟動都清掉真實國家：自訂國家曾可繞過遷移重新建出（如「中國」空史書）
  for (const n of LEGACY_REAL_COUNTRIES) {
    if (db.countries[n]) { delete db.countries[n]; delete db.edicts[n];
      db.entries = db.entries.filter(e => e.country !== n); }
  }
  // 「總歷史」是檢視模式不是國家：清掉舊版誤建的 __all__ 假國家與其開卷文
  if (db.countries["__all__"]) { delete db.countries["__all__"]; delete db.edicts["__all__"];
    db.entries = db.entries.filter(e => e.country !== "__all__"); }
  for (const u of Object.values(db.users)) if (isRealCountry(u.country)) u.country = PRESET_COUNTRIES[0];
  db.announcements ||= []; db.suggestions ||= []; db.academies ||= {}; db.boss ||= null;
  for (const u of Object.values(db.users)) ensureUserFields(u);
  PRESET_COUNTRIES.forEach(ensureCountry);
  saveDb();
}

// ---------- helpers ----------
const now = () => Date.now();
function taipeiDate(ts = now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
}
function hashPassword(pw, salt = crypto.randomBytes(16).toString("hex")) {
  return { salt, hash: crypto.scryptSync(pw, salt, 64).toString("hex") };
}
function verifyPassword(pw, user) {
  const h = crypto.scryptSync(pw, user.salt, 64);
  return crypto.timingSafeEqual(h, Buffer.from(user.hash, "hex"));
}
function newSession(username) {
  const token = crypto.randomBytes(32).toString("hex");
  db.sessions[crypto.createHash("sha256").update(token).digest("hex")] = { username, at: now() };
  saveDb();
  return token;
}
function authUser(req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || "");
  if (!m) return null;
  const s = db.sessions[crypto.createHash("sha256").update(m[1]).digest("hex")];
  if (!s) return null;
  return db.users[s.username] || null;
}
function ensureCountry(name) {
  if (name === "__all__") return { name, startYear: 1 }; // 總歷史檢視模式，永不建國
  if (!db.countries[name]) db.countries[name] = { name, startYear: 1, createdAt: now() }; // 架空曆元年起
  const c = db.countries[name];
  if (c.startYear !== 1) c.startYear = 1; // 校正舊版西元年份
  const opening = `架空曆元年，${name}史書開卷，眾人共寫架空歷史。`;
  const sys = db.entries.filter(e => e.country === name && e.system);
  if (sys.map(e => e.char).join("") !== opening) {
    db.entries = db.entries.filter(e => !(e.country === name && e.system));
    const openingEntries = [...opening].map(ch => ({ id: ++db.seq, country: name, char: ch, username: null, displayName: "史官", at: now(), system: true, hidden: false, reports: [] }));
    const firstUserIdx = db.entries.findIndex(e => e.country === name);
    if (firstUserIdx === -1) db.entries.push(...openingEntries);
    else db.entries.splice(firstUserIdx, 0, ...openingEntries);
    saveDb();
  }
  return c;
}

const inkMaxFor = user => user.guest ? RULES.guestInkMax : RULES.inkMax;
function refillInk(user) {
  // 墨水自動回復：每 inkRegenMs 回 1 點，約 2 分鐘回滿
  const t = now();
  if (!user.inkUpdatedAt) { user.inkUpdatedAt = t; return; }
  const cap = inkMaxFor(user);
  if (user.ink >= cap) { user.ink = cap; user.inkUpdatedAt = t; return; }
  const gained = Math.floor((t - user.inkUpdatedAt) / RULES.inkRegenMs);
  if (gained > 0) {
    user.ink = Math.min(cap, user.ink + gained);
    user.inkUpdatedAt = user.ink >= cap ? t : user.inkUpdatedAt + gained * RULES.inkRegenMs;
    saveDb();
  }
}
function countryEntries(name) { return db.entries.filter(e => e.country === name && !e.hidden); }
function countryStats(name) {
  const c = ensureCountry(name);
  const written = countryEntries(name).filter(e => !e.system);
  const total = written.length;
  const byUser = {};
  for (const e of written) byUser[e.username] = (byUser[e.username] || 0) + 1;
  const ranking = Object.entries(byUser).map(([username, chars]) => ({
    username, chars,
    displayName: db.users[username]?.displayName || username,
    guest: !!db.users[username]?.guest,
  })).sort((a, b) => b.chars - a.chars);
  const emperor = ranking.find(r => !r.guest && r.chars >= 10) || null; // 訪客不能當皇帝
  return {
    name, startYear: c.startYear,
    year: c.startYear + Math.floor(total / RULES.charsPerYear),
    totalChars: total,
    toNextYear: RULES.charsPerYear - (total % RULES.charsPerYear),
    emperor,
    ranking: ranking.slice(0, 50),
    edict: db.edicts[name] || null, dynasty: Math.floor((c.startYear + Math.floor(total / RULES.charsPerYear) - 1)/100)+1, power: total,
  };
}
function ensureUserFields(u){
  u.coins ??= 0; u.extraInk ??= 0; u.signinDay ??= 0; u.lastSigninDate ??= null;
  u.items ??= {}; u.academy ??= null; u.banned ??= false; u.monsterHp ??= 0; u.lastMonsterAt ??= 0;
  u.lastWelfareDate ??= null; u.levelRewarded ??= 0;
  u.lastTopicDate ??= null; u.lastDiplomacyDate ??= null;
  u.newcomerRewarded ??= (u.totalChars || 0) >= 10; // 老玩家不補發新人獎勵
  u.attrs ??= { 文采: 1+Math.floor(Math.random()*20), 運氣: 1+Math.floor(Math.random()*20), 魅力: 1+Math.floor(Math.random()*20) };
  return u;
}
const levelFor = chars => Math.floor(chars/50)+1;
const ADMIN_USER = process.env.ADMIN_USER || "denny3072";
const SIGNIN_REWARDS = [10,25,50,50,100,125,225];
const SHOP = {
  ink_bottle:{name:"墨水瓶",price:20,desc:"+30 額外墨水"},
  ink_barrel:{name:"墨水桶",price:80,desc:"+150 額外墨水"},
  rename_card:{name:"改名卡",price:50,desc:"改一次顯示名稱"},
  promo_pin:{name:"宣傳置頂",price:100,desc:"宣傳欄置頂 7 天"},
};
const BANNED_WORDS = ["幹你娘","操你媽","去死","白癡","智障"];
const DAILY_TOPICS = [
  "寫一場戰爭的開端","寫一位新皇帝登基","寫國家發現了寶藏","寫一場天災降臨",
  "寫一位英雄誕生","寫鄰國使者來訪","寫一座新城市建成","寫宮廷裡的陰謀",
  "寫百姓的日常生活","寫一場盛大的慶典","寫神秘的預言出現","寫將軍出征邊疆",
  "寫商隊帶來遠方的消息","寫一場婚禮或聯姻",
];
function dailyTopic() {
  const date = taipeiDate();
  const seed = [...date].reduce((a, c) => a + c.charCodeAt(0), 0);
  return { date, text: DAILY_TOPICS[seed % DAILY_TOPICS.length], reward: 30, minChars: 5 };
}
const DIPLOMACY_ACTIONS = {
  war: { label: "宣戰", status: "戰爭", verb: "向", tail: "宣戰，兩國邊境烽火燃起" },
  ally: { label: "結盟", status: "同盟", verb: "與", tail: "結為同盟，互通使者" },
  marriage: { label: "聯姻", status: "聯姻", verb: "與", tail: "聯姻，兩國結為姻親" },
};
function titleFor(chars) {
  if (chars >= 1000) return "帝師";
  if (chars >= 300) return "丞相";
  if (chars >= 100) return "太史令";
  if (chars >= 50) return "史官";
  if (chars >= 10) return "書生";
  return "庶民";
}
function publicUser(user) {
  refillInk(user);
  const stats = countryStats(user.country);
  const isEmperor = stats.emperor && stats.emperor.username === user.username;
  return {
    username: user.username, displayName: user.displayName, country: user.country, guest: !!user.guest,
    ink: user.ink, inkMax: inkMaxFor(user), inkRegenMs: RULES.inkRegenMs, totalChars: user.totalChars,
    title: isEmperor ? "皇帝" : user.guest ? "訪客史官" : titleFor(user.totalChars), isEmperor: !!isEmperor,
    cooldownUntil: user.lastWriteAt ? user.lastWriteAt + RULES.cooldownMs : 0,
    promo: user.promo || null,
    promoBonusClaimedToday: user.promoBonusDate === taipeiDate(),
    coins: user.coins||0, extraInk: user.extraInk||0, level: levelFor(user.totalChars),
    attrs: user.attrs, academy: user.academy, items: user.items||{},
    isAdmin: user.username===ADMIN_USER, banned: !!user.banned,
    signinDay: user.signinDay||0, signedToday: user.lastSigninDate===taipeiDate(),
    welfareClaimedToday: user.lastWelfareDate===taipeiDate(),
    topicDoneToday: user.lastTopicDate===taipeiDate(),
    diplomacyDoneToday: user.lastDiplomacyDate===taipeiDate(),
  };
}
function leaderboard() {
  return Object.values(db.users)
    .map(u => ({ username: u.username, displayName: u.displayName, country: u.country, chars: u.totalChars, guest: !!u.guest, title: u.guest ? "訪客史官" : titleFor(u.totalChars) }))
    .filter(u => u.chars > 0)
    .sort((a, b) => b.chars - a.chars).slice(0, 100);
}
function promoWall() {
  return Object.values(db.users)
    .filter(u => u.promo && (u.promo.yt || u.promo.ig))
    .map(u => ({ displayName: u.displayName, country: u.country, chars: u.totalChars, slogan: u.promo.slogan || "", yt: u.promo.yt || "", ig: u.promo.ig || "" }))
    .sort((a, b) => b.chars - a.chars).slice(0, 30);
}

// ---------- http ----------
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", c => { data += c; if (data.length > 20000) reject(new Error("too large")); });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error("bad json")); } });
  });
}
const guestCreates = {}; // IP -> 訪客建立時間（限流，防洗身分）
const graphemes = s => [...new Intl.Segmenter("zh", { granularity: "grapheme" }).segment(s)].map(x => x.segment);

function currentBoss(){
  const hour = Math.floor(now()/3600000);
  if(!db.boss || db.boss.hour!==hour){
    const names=["墨龍","史書守護者","亂世魔王","焚書暴君","時空巨獸"];
    db.boss={hour,name:names[hour%names.length],hp:1000,maxHp:1000,attackers:{}};
  }
  return {name:db.boss.name,hp:db.boss.hp,maxHp:db.boss.maxHp,attackers:Object.keys(db.boss.attackers).length};
}
async function api(req, res, url) {
  if (req.method === "OPTIONS") return send(res, 204, {});
  const me = authUser(req);

  if (url.pathname === "/api/state" && req.method === "GET") {
    const asked = url.searchParams.get("country");
    if (db.countries["__all__"]) { delete db.countries["__all__"]; db.entries = db.entries.filter(e=>e.country!=="__all__"); saveDb(); }
    const isAll = asked === "__all__";
    const country = (asked && !isAll && !isRealCountry(asked)) ? asked : (me?.country || "天衡帝國");
    const allTotal = db.entries.filter(e => !e.hidden && !e.system).length;
    const stats = isAll
      ? { name: "總歷史", startYear: 1, year: 1 + Math.floor(allTotal / RULES.charsPerYear),
          totalChars: allTotal, toNextYear: RULES.charsPerYear - (allTotal % RULES.charsPerYear),
          emperor: null, ranking: [], edict: null,
          dynasty: Math.floor(Math.floor(allTotal / RULES.charsPerYear) / 100) + 1, power: allTotal }
      : countryStats(country);
    const entries = isAll ? [] : countryEntries(country).slice(-3000)
      .map(e => ({ id: e.id, char: e.char, displayName: e.displayName, at: e.at, system: !!e.system }));
    const countries = Object.keys(db.countries).filter(n => n !== "__all__").map(n => {
      const s = countryStats(n);
      return { name: n, year: s.year, totalChars: s.totalChars, emperor: s.emperor?.displayName || null };
    }).sort((a, b) => b.totalChars - a.totalChars);
    const allEntries = asked==="__all__" ? db.entries.filter(e=>!e.hidden&&!e.system).slice(-3000).map(e=>({id:e.id,char:e.char,displayName:e.displayName,at:e.at,system:false,country:e.country})) : null;
    return send(res, 200, { rules: RULES, countries, country: stats, entries, allEntries,
      announcements: (db.announcements||[]).slice(-5).reverse(),
      suggestions: (db.suggestions||[]).slice(-20).reverse(),
      academies: Object.values(db.academies||{}).map(a=>({name:a.name,leader:a.leader,members:a.members.length,pool:a.pool,level:a.level})),
      boss: currentBoss(), shop: SHOP, signinRewards: SIGNIN_REWARDS,
      dailyTopic: dailyTopic(),
      relations: Object.entries(db.relations || {}).map(([key, r]) => ({ countries: key.split("|"), ...r })),
      diplomacyEvents: (db.diplomacyEvents || []).slice(-10).reverse(),
      leaderboard: leaderboard(), promos: promoWall(), me: me ? publicUser(me) : null, serverTime: now() });
  }

  if (url.pathname === "/api/register" && req.method === "POST") {
    const { username, displayName, password, country } = await readBody(req);
    const u = String(username || "").trim().toLowerCase();
    const dn = String(displayName || "").trim().slice(0, 20);
    const ctry = String(country || "天衡帝國").trim().slice(0, 12) || "天衡帝國";
    if (!/^[a-z0-9_]{3,20}$/.test(u)) return send(res, 400, { error: "帳號要 3–20 個英文小寫、數字或底線" });
    if (!dn) return send(res, 400, { error: "要填顯示名稱" });
    if (String(password || "").length < 6) return send(res, 400, { error: "密碼至少 6 個字" });
    if (isRealCountry(ctry)) return send(res, 400, { error: "這是架空歷史，請選虛構國度，或自訂一個架空國家" });
    if (db.users[u]) return send(res, 409, { error: "這個帳號已經有人用了" });
    ensureCountry(ctry);
    const { salt, hash } = hashPassword(String(password));
    db.users[u] = ensureUserFields({ username: u, displayName: dn, salt, hash, country: ctry, ink: RULES.inkStart, inkUpdatedAt: now(), totalChars: 0, lastWriteAt: 0, promo: null, promoBonusDate: null, createdAt: now() });
    saveDb();
    return send(res, 200, { token: newSession(u), me: publicUser(db.users[u]) });
  }

  if (url.pathname === "/api/guest" && req.method === "POST") {
    // 免註冊試寫：填名字就能寫，身分牌（session token）存在瀏覽器。
    // 訪客墨水上限 30、不能當皇帝/宣傳/檢舉；綁定帳號後字數全保留。
    const { displayName, country } = await readBody(req);
    let dn = String(displayName || "").trim().slice(0, 16);
    const ctry = String(country || "天衡帝國").trim().slice(0, 12) || "天衡帝國";
    if (!dn) return send(res, 400, { error: "先填你的史官名字" });
    if (isRealCountry(ctry)) return send(res, 400, { error: "這是架空歷史，請選虛構國度，或自訂一個架空國家" });
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    const t = now();
    guestCreates[ip] = (guestCreates[ip] || []).filter(x => t - x < 3600000);
    if (guestCreates[ip].length >= 8) return send(res, 429, { error: "訪客身分建立太頻繁，稍等一下，或直接註冊正式帳號" });
    guestCreates[ip].push(t);
    if (Object.values(db.users).some(u => u.displayName === dn)) {
      let n; do { n = 10 + Math.floor(Math.random() * 90); } while (Object.values(db.users).some(u => u.displayName === dn + "#" + n));
      dn = dn + "#" + n;
    }
    ensureCountry(ctry);
    const u = "guest_" + crypto.randomBytes(6).toString("hex");
    db.users[u] = ensureUserFields({ username: u, displayName: dn, guest: true, country: ctry, ink: RULES.guestInkMax, inkUpdatedAt: t, totalChars: 0, lastWriteAt: 0, promo: null, promoBonusDate: null, createdAt: t });
    saveDb();
    return send(res, 200, { token: newSession(u), me: publicUser(db.users[u]) });
  }

  if (url.pathname === "/api/login" && req.method === "POST") {
    const { username, password } = await readBody(req);
    const user = db.users[String(username || "").trim().toLowerCase()];
    if (!user || !verifyPassword(String(password || ""), user)) return send(res, 401, { error: "帳號或密碼不對" });
    return send(res, 200, { token: newSession(user.username), me: publicUser(user) });
  }

  if (!me) return send(res, 401, { error: "要先登入才能寫" });
  refillInk(me);
  const body = req.method === "POST" ? await readBody(req) : {};

  if (url.pathname === "/api/claim" && req.method === "POST") {
    // 訪客綁定正式帳號：字數、國家、墨水全保留，墨水上限升到 65
    if (!me.guest) return send(res, 400, { error: "你已經是正式帳號了" });
    const u = String(body.username || "").trim().toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(u)) return send(res, 400, { error: "帳號要 3–20 個英文小寫、數字或底線" });
    if (String(body.password || "").length < 6) return send(res, 400, { error: "密碼至少 6 個字" });
    if (db.users[u]) return send(res, 409, { error: "這個帳號已經有人用了" });
    const old = me.username;
    const { salt, hash } = hashPassword(String(body.password));
    delete db.users[old];
    me.username = u; me.guest = false; me.salt = salt; me.hash = hash;
    db.users[u] = me;
    for (const e of db.entries) if (e.username === old) e.username = u;
    for (const s of Object.values(db.sessions)) if (s.username === old) s.username = u;
    saveDb();
    return send(res, 200, { me: publicUser(me) });
  }
  if (me.guest && ["/api/promo", "/api/edict", "/api/report", "/api/hide"].includes(url.pathname))
    return send(res, 403, { error: "訪客史官不能用這個功能，綁定正式帳號就能用了（寫過的字會保留）" });

  if (url.pathname === "/api/write" && req.method === "POST") {
    // 一次打一整句落筆，落筆後冷卻 5 秒；墨水照字數扣
    const text = String(body.text ?? body.char ?? "").replace(/\s+/g, "");
    const chars = graphemes(text);
    if (!chars.length) return send(res, 400, { error: "先打一句話再落筆" });
    if (chars.length > RULES.maxSentenceChars) return send(res, 400, { error: `一句最多 ${RULES.maxSentenceChars} 字，你打了 ${chars.length} 字` });
    const wait = me.lastWriteAt + RULES.cooldownMs - now();
    if (wait > 0) return send(res, 429, { error: `還要等 ${(wait / 1000).toFixed(1)} 秒才能再次落筆`, waitMs: wait });
    if (me.banned) return send(res, 403, { error: "你已被管理員封禁，不能落筆" });
    if (BANNED_WORDS.some(w=>text.includes(w))) return send(res, 400, { error: "AI 審核：這句話含有不當用語，換個說法吧" });
    const cost = chars.length * RULES.inkCostPerChar;
    if (me.ink + (me.extraInk||0) < cost) return send(res, 403, { error: `墨水不夠：這句 ${chars.length} 字要 ${cost} 墨水，你剩 ${me.ink}＋額外 ${me.extraInk||0}。墨水約 2 分鐘回滿，或簽到/打怪拿額外墨水` });
    const recent = countryEntries(me.country).slice(-12).map(e => e.char).join("");
    if (BANNED.some(b => (recent + text).toLowerCase().includes(b))) return send(res, 400, { error: "史書裡不能寫網址，宣傳請用宣傳欄" });
    if (chars.length >= 5 && chars.every(c => c === chars[0])) return send(res, 400, { error: "同一個字連寫太多次了，換句話吧（防止內容暴走）" });
    const before = countryStats(me.country);
    const at = now();
    for (const ch of chars) db.entries.push({ id: ++db.seq, country: me.country, char: ch, username: me.username, displayName: me.displayName, at, system: false, hidden: false, reports: [] });
    const fromInk = Math.min(me.ink, cost); me.ink -= fromInk; me.extraInk = (me.extraInk||0) - (cost - fromInk); me.inkUpdatedAt = at;
    me.coins = (me.coins||0) + Math.floor(chars.length/10); // 每寫 10 字得 1 金錢
    const lv = levelFor(me.totalChars + chars.length);
    if (lv > (me.levelRewarded||0)) { me.extraInk += 25*(lv-(me.levelRewarded||0)); me.levelRewarded = lv; } // 升級得 25 額外墨水
    const rewards = [];
    const topic = dailyTopic();
    if (chars.length >= topic.minChars && me.lastTopicDate !== topic.date) {
      me.lastTopicDate = topic.date; me.extraInk += topic.reward;
      rewards.push(`完成每日史題「${topic.text}」，額外墨水 +${topic.reward}`);
    }
    if (!me.newcomerRewarded && me.totalChars + chars.length >= 10) {
      me.newcomerRewarded = true; me.extraInk += 50; me.coins += 20;
      rewards.push("寫滿 10 字！新人獎勵：額外墨水 +50、金錢 +20");
    }
    me.totalChars += chars.length;
    me.lastWriteAt = at;
    saveDb();
    const after = countryStats(me.country);
    return send(res, 200, { text, chars: chars.length, rewards, me: publicUser(me), country: after, yearAdvanced: after.year > before.year });
  }

  if (url.pathname === "/api/diplomacy" && req.method === "POST") {
    // 國與國互動：只有皇帝能發動，每天一次，事件記入外交欄並改變兩國關係
    const target = String(body.target || "").trim();
    const act = DIPLOMACY_ACTIONS[body.action];
    if (!act) return send(res, 400, { error: "外交行動要是宣戰、結盟或聯姻" });
    if (!target || target === me.country) return send(res, 400, { error: "要選一個別的國家" });
    if (!db.countries[target]) return send(res, 404, { error: "沒有這個國家" });
    const stats = countryStats(me.country);
    if (!stats.emperor || stats.emperor.username !== me.username)
      return send(res, 403, { error: `只有${me.country}的皇帝能發動外交（本國第一且滿 10 字者登基）` });
    if (me.lastDiplomacyDate === taipeiDate())
      return send(res, 429, { error: "今天已經發動過外交了，明天再來" });
    me.lastDiplomacyDate = taipeiDate();
    db.relations ||= {}; db.diplomacyEvents ||= [];
    const key = [me.country, target].sort().join("|");
    db.relations[key] = { status: act.status, at: now(), by: me.displayName };
    const event = { from: me.country, to: target, action: body.action, status: act.status, by: me.displayName, at: now(),
      text: `${me.country}皇帝${me.displayName}${act.verb}${target}${act.tail}。` };
    db.diplomacyEvents.push(event);
    saveDb();
    return send(res, 200, { event, me: publicUser(me) });
  }

  if (url.pathname === "/api/promo" && req.method === "POST") {
    if (me.totalChars < RULES.promoMinChars) return send(res, 403, { error: `先寫滿 ${RULES.promoMinChars} 個字才能宣傳（你現在 ${me.totalChars} 字）` });
    const yt = String(body.yt || "").trim(), ig = String(body.ig || "").trim(), slogan = String(body.slogan || "").trim().slice(0, 40);
    const okYt = !yt || /^https:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(yt);
    const okIg = !ig || /^https:\/\/(www\.)?instagram\.com\//.test(ig);
    if (!okYt) return send(res, 400, { error: "YouTube 網址格式不對，要貼 youtube.com 或 youtu.be 的連結" });
    if (!okIg) return send(res, 400, { error: "IG 網址格式不對，要貼 instagram.com 的連結" });
    if (!yt && !ig) return send(res, 400, { error: "宣傳要填 YT 或 IG 網址（至少一個）" });
    me.promo = { yt, ig, slogan };
    let bonus = 0;
    if (me.promoBonusDate !== taipeiDate()) {
      bonus = Math.min(RULES.promoInkBonus, RULES.inkMax - me.ink);
      me.ink += bonus;
      me.promoBonusDate = taipeiDate();
    }
    saveDb();
    return send(res, 200, { me: publicUser(me), bonus, promos: promoWall() });
  }

  if (url.pathname === "/api/edict" && req.method === "POST") {
    const stats = countryStats(me.country);
    if (!stats.emperor || stats.emperor.username !== me.username) return send(res, 403, { error: "只有本國排行榜第一的皇帝能下詔令" });
    const text = String(body.text || "").trim().slice(0, 60);
    if (!text) return send(res, 400, { error: "詔令不能空白" });
    db.edicts[me.country] = { text, by: me.displayName, at: now() };
    saveDb();
    return send(res, 200, { edict: db.edicts[me.country] });
  }

  if (url.pathname === "/api/report" && req.method === "POST") {
    const e = db.entries.find(x => x.id === body.entryId);
    if (!e || e.system) return send(res, 404, { error: "找不到這個字" });
    if (!e.reports.includes(me.username)) e.reports.push(me.username);
    if (e.reports.length >= 3) e.hidden = true;
    saveDb();
    return send(res, 200, { hidden: e.hidden, reports: e.reports.length });
  }

  if (url.pathname === "/api/hide" && req.method === "POST") {
    const e = db.entries.find(x => x.id === body.entryId);
    if (!e) return send(res, 404, { error: "找不到這個字" });
    const stats = countryStats(e.country);
    if (!stats.emperor || stats.emperor.username !== me.username) return send(res, 403, { error: "只有皇帝能刪字治國" });
    e.hidden = true; saveDb();
    return send(res, 200, { hidden: true });
  }

  if (url.pathname === "/api/country" && req.method === "POST") {
    const ctry = String(body.country || "").trim().slice(0, 12);
    if (!ctry) return send(res, 400, { error: "要填國家" });
    if (isRealCountry(ctry)) return send(res, 400, { error: "這是架空歷史，請選虛構國度，或自訂一個架空國家" });
    ensureCountry(ctry);
    me.country = ctry; saveDb();
    return send(res, 200, { me: publicUser(me) });
  }

  // ===== 大更新：簽到/商店/打怪/Boss/拼手氣/書院/建議/福利/管理員 =====
  if (url.pathname === "/api/signin" && req.method === "POST") {
    if (me.lastSigninDate === taipeiDate()) return send(res, 400, { error: "今天已經簽到過了" });
    const yesterday = taipeiDate(now()-86400000);
    me.signinDay = me.lastSigninDate === yesterday ? (me.signinDay % 7) + 1 : 1;
    const reward = SIGNIN_REWARDS[me.signinDay-1];
    me.extraInk = (me.extraInk||0) + reward; me.lastSigninDate = taipeiDate(); saveDb();
    return send(res, 200, { day: me.signinDay, reward, me: publicUser(me) });
  }
  if (url.pathname === "/api/welfare" && req.method === "POST") {
    if (me.lastWelfareDate === taipeiDate()) return send(res, 400, { error: "今天的福利領過了" });
    me.lastWelfareDate = taipeiDate(); me.coins=(me.coins||0)+10; me.extraInk=(me.extraInk||0)+15; saveDb();
    return send(res, 200, { me: publicUser(me) });
  }
  if (url.pathname === "/api/shop" && req.method === "POST") {
    const item = SHOP[body.item]; if (!item) return send(res, 400, { error: "沒有這個道具" });
    if ((me.coins||0) < item.price) return send(res, 403, { error: `金錢不夠：要 ${item.price}，你有 ${me.coins||0}。打怪和寫史都能賺金錢` });
    me.coins -= item.price;
    if (body.item==="ink_bottle") me.extraInk=(me.extraInk||0)+30;
    else if (body.item==="ink_barrel") me.extraInk=(me.extraInk||0)+150;
    else { me.items=me.items||{}; me.items[body.item]=(me.items[body.item]||0)+1;
      if(body.item==="promo_pin") me.promoPinUntil = now()+7*86400000; }
    saveDb(); return send(res, 200, { me: publicUser(me) });
  }
  if (url.pathname === "/api/rename" && req.method === "POST") {
    if (!(me.items?.rename_card>0)) return send(res, 403, { error: "沒有改名卡，去商店買一張" });
    const dn = String(body.displayName||"").trim().slice(0,16);
    if (!dn) return send(res, 400, { error: "要填新名字" });
    me.items.rename_card--; me.displayName = dn; saveDb();
    return send(res, 200, { me: publicUser(me) });
  }
  if (url.pathname === "/api/monster" && req.method === "POST") {
    if (now() - (me.lastMonsterAt||0) < 3000) return send(res, 429, { error: "打太快了，喘口氣" });
    me.lastMonsterAt = now();
    if (!me.monsterHp || me.monsterHp<=0) me.monsterHp = 20 + Math.floor(Math.random()*31);
    const dmg = 5 + Math.floor(Math.random()*11) + Math.floor((me.attrs?.文采||10)/4);
    me.monsterHp -= dmg;
    let reward = 0;
    if (me.monsterHp<=0) { reward = 1+Math.floor(Math.random()*25); me.coins=(me.coins||0)+reward; me.monsterHp=0; }
    saveDb();
    return send(res, 200, { dmg, monsterHp: Math.max(0,me.monsterHp), reward, me: publicUser(me) });
  }
  if (url.pathname === "/api/boss" && req.method === "POST") {
    const boss = currentBoss();
    if (boss.hp<=0) return send(res, 400, { error: "這小時的 Boss 已被打倒，下一小時刷新" });
    if ((me.extraInk||0) < 10) return send(res, 403, { error: "打 Boss 要 10 額外墨水，簽到可以拿" });
    me.extraInk -= 10;
    const dmg = 20 + Math.floor(Math.random()*41);
    db.boss.hp = Math.max(0, db.boss.hp - dmg);
    db.boss.attackers[me.username] = (db.boss.attackers[me.username]||0)+dmg;
    let reward = 0;
    if (db.boss.hp<=0) { reward = 100; me.coins=(me.coins||0)+reward; me.extraInk+=50; }
    saveDb();
    return send(res, 200, { dmg, boss: currentBoss(), reward, me: publicUser(me) });
  }
  if (url.pathname === "/api/gamble" && req.method === "POST") {
    const stake = Math.floor(Number(body.stake)||0);
    if (stake<=0 || stake>(me.extraInk||0)) return send(res, 400, { error: "下注額外墨水不對" });
    me.extraInk -= stake;
    const win = Math.random() < 0.25;
    if (win) me.extraInk += stake*4;
    saveDb();
    return send(res, 200, { win, stake, me: publicUser(me) });
  }
  if (url.pathname === "/api/suggest" && req.method === "POST") {
    const text = String(body.text||"").trim().slice(0,200);
    if (!text) return send(res, 400, { error: "建議不能空白" });
    db.suggestions.push({ by: me.displayName, text, at: now() });
    db.suggestions = db.suggestions.slice(-100); saveDb();
    return send(res, 200, { ok: true });
  }
  if (url.pathname === "/api/academy" && req.method === "POST") {
    const action = body.action;
    if (action==="create") {
      const name = String(body.name||"").trim().slice(0,12);
      if (!name) return send(res, 400, { error: "書院要取名字" });
      if (db.academies[name]) return send(res, 409, { error: "這間書院已經存在" });
      if (me.academy) return send(res, 400, { error: "你已經有書院了" });
      db.academies[name] = { name, leader: me.displayName, members:[me.username], pool:0, level:1 };
      me.academy = name;
    } else if (action==="join") {
      const a = db.academies[body.name]; if (!a) return send(res, 404, { error: "找不到這間書院" });
      if (me.academy) return send(res, 400, { error: "你已經有書院了" });
      a.members.push(me.username); me.academy = a.name;
    } else if (action==="donate") {
      const a = db.academies[me.academy]; if (!a) return send(res, 400, { error: "你還沒有書院" });
      const amt = Math.floor(Number(body.amount)||0);
      if (amt<=0 || amt>(me.extraInk||0)) return send(res, 400, { error: "捐獻額外墨水不對" });
      me.extraInk -= amt; a.pool += amt; a.level = 1+Math.floor(a.pool/200);
    } else if (action==="withdraw") {
      const a = db.academies[me.academy]; if (!a) return send(res, 400, { error: "你還沒有書院" });
      const amt = Math.floor(Number(body.amount)||0);
      if (amt<=0 || amt>a.pool) return send(res, 400, { error: "書院墨池不夠" });
      a.pool -= amt; me.extraInk=(me.extraInk||0)+amt;
    } else return send(res, 400, { error: "unknown action" });
    saveDb(); return send(res, 200, { me: publicUser(me) });
  }
  if (url.pathname.startsWith("/api/admin/") && req.method === "POST") {
    if (me.username !== ADMIN_USER) return send(res, 403, { error: "只有管理員能用" });
    if (url.pathname==="/api/admin/announce") {
      const text=String(body.text||"").trim().slice(0,200);
      if(!text) return send(res,400,{error:"公告不能空白"});
      db.announcements.push({text,at:now()}); db.announcements=db.announcements.slice(-20);
    } else if (url.pathname==="/api/admin/grant") {
      const t=db.users[String(body.username||"").toLowerCase()];
      if(!t) return send(res,404,{error:"找不到這個帳號"});
      ensureUserFields(t);
      t.coins=(t.coins||0)+(Math.floor(Number(body.coins)||0));
      t.extraInk=(t.extraInk||0)+(Math.floor(Number(body.extraInk)||0));
    } else if (url.pathname==="/api/admin/ban") {
      const t=db.users[String(body.username||"").toLowerCase()];
      if(!t) return send(res,404,{error:"找不到這個帳號"});
      t.banned = body.banned!==false;
    } else return send(res,404,{error:"not found"});
    saveDb(); return send(res,200,{ok:true});
  }

  return send(res, 404, { error: "not found" });
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    let file = url.pathname === "/" ? "/index.html" : url.pathname;
    const full = path.join(PUBLIC_DIR, path.normalize(file));
    if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404); return res.end("404");
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
    fs.createReadStream(full).pipe(res);
  } catch (err) {
    send(res, 500, { error: String(err.message || err) });
  }
});
if (require.main === module) {
  initDb()
    .then(() => server.listen(PORT, () => console.log(`共寫史書 backend on :${PORT}`)))
    .catch(e => { console.error("init failed:", e.message); process.exit(1); });
}
module.exports = { server, RULES, initDb };
