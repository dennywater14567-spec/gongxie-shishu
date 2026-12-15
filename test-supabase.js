// 模擬 Supabase REST：驗證後端重啟後史書還在（Render 免費版睡醒不遺失）
const http = require("http");
const { spawn } = require("child_process");
const assert = require("assert");

let stored = null;
const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", c => body += c);
  req.on("end", () => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "GET") return res.end(JSON.stringify(stored ? [{ data: stored }] : []));
    if (req.method === "POST") { stored = JSON.parse(body).data; return res.end("[]"); }
    res.end("[]");
  });
});

function startBackend(mockPort) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", ["server.js"], {
      cwd: __dirname,
      env: { ...process.env, PORT: "0", SUPABASE_URL: `http://127.0.0.1:${mockPort}`, SUPABASE_SERVICE_KEY: "test-key" },
    });
    // server.js 用 PORT 環境變數；0 會隨機，但我們不知道埠號，改用固定埠
    child.kill();
    const port = 34000 + Math.floor(Math.random() * 2000);
    const c2 = spawn("node", ["server.js"], {
      cwd: __dirname,
      env: { ...process.env, PORT: String(port), SUPABASE_URL: `http://127.0.0.1:${mockPort}`, SUPABASE_SERVICE_KEY: "test-key" },
    });
    c2.stdout.on("data", d => { if (String(d).includes("backend on")) resolve({ child: c2, port }); });
    c2.stderr.on("data", d => console.error("[backend]", String(d)));
    c2.on("exit", code => reject(new Error("backend exited " + code)));
    setTimeout(() => reject(new Error("backend start timeout")), 8000);
  });
}

(async () => {
  await new Promise(r => mock.listen(0, r));
  const mockPort = mock.address().port;
  const call = async (port, path, body, token) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, j: await r.json() };
  };

  let { child, port } = await startBackend(mockPort);
  let r = await call(port, "/api/register", { username: "persist1", displayName: "持久史官", password: "secret1", country: "天衡帝國" });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  r = await call(port, "/api/write", { char: "永" }, r.j.token);
  assert.equal(r.status, 200);
  await new Promise(res => setTimeout(res, 700)); // 等 debounce 存檔
  assert.ok(stored && stored.entries.some(e => e.char === "永"), "已存進 Supabase 模擬庫");
  console.log("✓ 寫字已存入 Supabase");
  child.kill();
  await new Promise(res => setTimeout(res, 300));

  ({ child, port } = await startBackend(mockPort));
  r = await call(port, "/api/state?country=" + encodeURIComponent("天衡帝國"));
  assert.ok(r.j.entries.some(e => e.char === "永"), "重啟後史書還在");
  assert.equal(r.j.leaderboard[0].displayName, "持久史官");
  console.log("✓ 後端重啟後史書與排行榜還在");
  child.kill(); mock.close();
  console.log("\nSupabase 持久化測試通過");
})().catch(e => { console.error("測試失敗", e); process.exit(1); });
