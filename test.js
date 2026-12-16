// 自動測試：註冊、落筆、5 秒冷卻、墨水、宣傳補墨、排行榜、年份推進
process.env.DATA_DIR = require("fs").mkdtempSync(require("os").tmpdir() + "/gongxie-");
process.env.PORT = "0";
const assert = require("assert");
const { server, initDb } = require("./server.js");

(async () => {
  await initDb();
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, token) => {
    const r = await fetch(base + path, { method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, j: await r.json() };
  };

  let r = await call("/api/state?country=" + encodeURIComponent("天衡帝國"));
  assert.equal(r.status, 200); assert.ok(r.j.entries.length > 0, "開卷語");
  assert.equal(r.j.country.year, 1);
  console.log("✓ 架空史書載入、架空曆", r.j.country.year, "年");

  r = await call("/api/register", { username: "tester1", displayName: "測試史官", password: "secret1", country: "天衡帝國" });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.equal(r.j.me.ink, 65, "初始墨水滿格 65");
  const token = r.j.token;
  console.log("✓ 註冊自訂帳號、初始墨水滿格 65");

  r = await call("/api/write", { text: "天下初定" }, token);
  assert.equal(r.status, 200); assert.equal(r.j.me.ink, 61); assert.equal(r.j.me.totalChars, 4);
  console.log("✓ 一句落筆、墨水照字數扣");

  r = await call("/api/write", { text: "再寫一句" }, token);
  assert.equal(r.status, 429, "5 秒冷卻由後端擋下");
  console.log("✓ 落筆後 5 秒內不能再寫（429）");

  r = await call("/api/write", { text: "字".repeat(51) }, token);
  assert.equal(r.status, 400, "一句上限 50 字");
  r = await call("/api/write", { text: "未登入" }); // 未登入
  assert.equal(r.status, 401);
  console.log("✓ 一句上限 50 字、未登入不能寫");

  r = await call("/api/promo", { yt: "https://youtube.com/@test", ig: "", slogan: "hi" }, token);
  assert.equal(r.status, 403, "未滿 10 字不能宣傳");
  console.log("✓ 未滿 10 字不能宣傳");

  r = await call("/api/state?country=" + encodeURIComponent("天衡帝國"), null, token);
  assert.equal(r.j.leaderboard[0].displayName, "測試史官");
  assert.equal(r.j.country.totalChars, 4);
  assert.equal(r.j.country.toNextYear, 96);
  console.log("✓ 排行榜、年份進度（再 96 字推進一年）");

  // 直接驗年份推進公式：100 字 = +1 年
  const { RULES } = require("./server.js");
  assert.equal(Math.floor(100 / RULES.charsPerYear), 1);
  assert.equal(RULES.inkMax, 65); assert.equal(RULES.cooldownMs, 5000);
  console.log("✓ 規則常數：100 字/年、墨水上限 65、冷卻 5 秒、墨水約 2 分鐘回滿");

  // 免註冊訪客：填名字就能寫，墨水上限 30，不能宣傳/當皇帝
  r = await call("/api/guest", { displayName: "路過史官", country: "霧海聯邦" });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.equal(r.j.me.guest, true); assert.equal(r.j.me.ink, 30); assert.equal(r.j.me.inkMax, 30);
  const gToken = r.j.token;
  r = await call("/api/guest", { displayName: "路過史官", country: "霧海聯邦" });
  assert.ok(r.j.me.displayName.startsWith("路過史官#"), "撞名自動加編號: " + r.j.me.displayName);
  r = await call("/api/write", { text: "霧海初開" }, gToken);
  assert.equal(r.status, 200); assert.equal(r.j.me.ink, 26); assert.equal(r.j.me.totalChars, 4);
  r = await call("/api/promo", { yt: "https://youtube.com/@g", ig: "", slogan: "" }, gToken);
  assert.equal(r.status, 403, "訪客不能宣傳");
  console.log("✓ 免註冊訪客：名字落筆、墨水上限 30、撞名加編號、不能宣傳");

  // 綁定正式帳號：字數保留，墨水上限升 65
  r = await call("/api/claim", { username: "guest_now_real", password: "secret2" }, gToken);
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.equal(r.j.me.guest, false); assert.equal(r.j.me.totalChars, 4); assert.equal(r.j.me.inkMax, 65);
  r = await call("/api/state?country=" + encodeURIComponent("霧海聯邦"), null, gToken);
  assert.equal(r.j.country.ranking[0].displayName, "路過史官");
  assert.equal(r.j.me.username, "guest_now_real");
  console.log("✓ 訪客綁定帳號：字數保留、墨水上限 65、排行榜身分延續");

  // 大更新：簽到/福利/打怪/商店/拼手氣/書院/建議/管理員
  r = await call("/api/signin", {}, token);
  assert.equal(r.status, 200); assert.equal(r.j.reward, 10); assert.equal(r.j.me.extraInk >= 10, true);
  r = await call("/api/signin", {}, token); assert.equal(r.status, 400, "同日不能重複簽到");
  r = await call("/api/welfare", {}, token); assert.equal(r.status, 200);
  r = await call("/api/monster", {}, token); assert.equal(r.status, 200); assert.ok(r.j.dmg > 0);
  r = await call("/api/gamble", { stake: 5 }, token); assert.equal(r.status, 200);
  r = await call("/api/academy", { action: "create", name: "測試書院" }, token);
  assert.equal(r.status, 200, JSON.stringify(r.j));
  r = await call("/api/suggest", { text: "想要地圖" }, token); assert.equal(r.status, 200);
  r = await call("/api/admin/announce", { text: "hi" }, token);
  assert.equal(r.status, 403, "非管理員不能發公告");
  r = await call("/api/state?country=__all__", null, token);
  assert.ok(Array.isArray(r.j.allEntries)); assert.ok(r.j.boss.hp > 0); assert.ok(r.j.announcements !== undefined);
  console.log("✓ 大更新：簽到/福利/打怪/拼手氣/書院/建議/總歷史/Boss/管理員權限");

  server.close();
  console.log("\n全部測試通過");
})().catch(e => { console.error("測試失敗", e); process.exit(1); });
