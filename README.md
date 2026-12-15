# 共寫史書

所有人共同編寫的歷史：一國一本史書，從當前年份開始，每寫滿 **100 字**，該國年份推進 1 年。

## 玩法 / 大規則
1. 選歸屬國家（可自訂新國家），寫自己國家的史書，所有人共同編寫。
2. 排行榜比誰編得多（天下總榜 + 本國榜）；本國第一名（滿 10 字）是**皇帝**，能下詔令、刪字治國。
3. 每 **5 秒**才能寫一個字，由後端判定，防止內容暴走（另外擋網址、連寫同字、3 人檢舉隱藏）。
4. 不能無限寫：初始墨水 **35**，每字耗 1，每天 **00:00（台北時間）**恢復；宣傳每日補 10，上限 **65**。
5. 動力：排行榜、稱號（庶民→書生→史官→太史令→丞相→帝師）、成就、皇帝詔令、**宣傳欄**。
6. 宣傳要填 YT / IG 網址（至少一個），寫滿 10 字才能上宣傳欄。
7. 要寫先註冊帳號（自訂帳號 + 顯示名稱 + 密碼），不用 Google。密碼以 scrypt 加鹽雜湊存後端。

## 架構（要用後端）
- `server.js`：零依賴 Node 後端。帳號、墨水、5 秒冷卻、年份、排行榜、宣傳全部在後端判定與儲存（`data/db.json`，可用 `DATA_DIR` 改位置）。
- `docs/`：前端（同時是 GitHub Pages 的發布資料夾）。**不放任何 API key / 密鑰**，只在 `docs/config.js` 放後端公開網址。
- 後端連不上時（例如 GitHub Pages 尚未接後端），前端會自動進入標示清楚的「本機試寫模式」，只存在該裝置，方便先測試介面；接上後端即為多人正式版。

## 本機跑
```bash
node server.js        # http://localhost:3000
node test.js          # 自動測試
```

## 部署後端（多人正式版需要）
GitHub Pages 只能放前端，不能跑後端。推薦免費組合：**Render 免費跑後端 + Supabase 免費資料庫存史書**（Render 免費版睡醒檔案會重置，資料放 Supabase 就不會遺失）。

1. **Supabase**（supabase.com，用 GitHub 登入）：New project → 建好後到 SQL Editor 貼上 `supabase.sql` 執行 → Settings → API 複製 **Project URL** 與 **service_role key**。
2. **Render**（render.com，用 GitHub 登入）：New → Blueprint → 選這個 repo（已附 `render.yaml`）→ 填環境變數 `SUPABASE_URL` 與 `SUPABASE_SERVICE_KEY`（上一步複製的，**只填在 Render，不要貼到聊天或 repo**）→ Deploy。
3. 部署完成拿到網址（例如 `https://gongxie-shishu.onrender.com`），填進 `docs/config.js` 的 `window.API_BASE` 再 push，Pages 前端就會連到多人後端。後端本身也同時 serve 前端，直接開後端網址也能玩。

注意：Render 免費版 15 分鐘沒人用會睡覺，下一個人打開要等約 1 分鐘喚醒，資料在 Supabase 不受影響。付費替代：Render Starter + persistent disk，程式不用改（不設 Supabase 環境變數即用本機檔案，`DATA_DIR` 指到 disk）。

## GitHub Pages（前端測試）
到 repo 的 Settings → Pages → Source 選 **Deploy from a branch**，Branch 選 `main`、資料夾選 `/docs`，按 Save。之後每次 push 到 `main`，Pages 就會更新。
