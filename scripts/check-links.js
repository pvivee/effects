// 檢查 data.js 裡所有「圖片／影片」網址還活不活著。
// 由 GitHub Actions 每週自動執行（見 check-links.yml）。有失效的會自動開一個 Issue 列出清單，全部恢復後會自動關閉。
const fs = require("fs"), path = require("path"), vm = require("vm");

const ROOT = process.env.ROOT || process.cwd();
const UA = "Mozilla/5.0 (compatible; effects-link-check/1.0)";
const MARK = "[自動檢查]";
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- 讀取 data.js，整理出所有要檢查的網址 ---------- */
const DATA = vm.runInNewContext(fs.readFileSync(path.join(ROOT, "data.js"), "utf8") + ";DATA");
const items = new Map();                       // url -> [{name, where}]
const add = (url, name, where) => { if (!url) return; if (!items.has(url)) items.set(url, []); items.get(url).push({ name, where }); };
for (const e of DATA) {
  add(e.idle && e.idle.img, e.name, "待機圖");
  add(e.atk && e.atk.img, e.name, "攻擊圖");
  add(e.video && e.video.url, e.name, "影片");
}

/* ---------- 檢查單一網址 ---------- */
async function probe(url) {
  if (!/^https?:/i.test(url)) {                // 放在自己 repo 裡的檔案（例如 videos/xxx.mp4）
    const p = path.join(ROOT, decodeURI(url.split("?")[0].split("#")[0]));
    return fs.existsSync(p) ? { ok: true } : { dead: true, why: "repo 裡找不到這個檔案" };
  }
  let last = "未知錯誤";
  for (let i = 0; i < 3; i++) {
    try {
      const opt = m => ({ method: m, redirect: "follow", signal: AbortSignal.timeout(20000),
                          headers: m === "GET" ? { "User-Agent": UA, Range: "bytes=0-0" } : { "User-Agent": UA } });
      let r = await fetch(url, opt("HEAD"));
      if ([400, 403, 405, 501].includes(r.status)) r = await fetch(url, opt("GET"));
      if (/imgur\.com\/removed/i.test(r.url)) return { dead: true, why: "圖片已被 imgur 刪除" };
      if (r.status === 404 || r.status === 410) return { dead: true, why: `HTTP ${r.status}（檔案已不存在）` };
      if (r.ok || r.status === 206) {
        const ct = r.headers.get("content-type") || "";
        if (/text\/html/i.test(ct)) return { dead: true, why: "回傳的是網頁，不是圖片／影片（可能已移除）" };
        return { ok: true };
      }
      last = `HTTP ${r.status}`;
      if (r.status === 429 || r.status >= 500) { await sleep(2000 * (i + 1)); continue; }
      return { unsure: true, why: last };
    } catch (e) {
      last = `連線失敗（${(e.cause && e.cause.code) || e.name}）`;
      await sleep(1500);
    }
  }
  return { unsure: true, why: last };
}

/* ---------- 並行檢查 ---------- */
async function main() {
  const urls = [...items.keys()], results = new Map();
  let idx = 0;
  const worker = async () => { while (idx < urls.length) { const u = urls[idx++]; results.set(u, await probe(u)); await sleep(80); } };
  await Promise.all(Array.from({ length: 6 }, worker));

  const dead = [], unsure = [];
  for (const [u, r] of results) {
    if (r.dead) items.get(u).forEach(x => dead.push({ ...x, url: u, why: r.why }));
    else if (r.unsure) items.get(u).forEach(x => unsure.push({ ...x, url: u, why: r.why }));
  }
  const esc = s => String(s).replace(/\|/g, "\\|");
  const row = x => `| ${esc(x.name)} | ${x.where} | ${esc(x.url)} | ${esc(x.why)} |`;
  const table = list => ["| 特效 | 位置 | 網址 | 原因 |", "|---|---|---|---|", ...list.slice(0, 150).map(row)].join("\n")
                       + (list.length > 150 ? `\n\n（只列出前 150 筆，共 ${list.length} 筆）` : "");
  const stamp = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  let md = `<!-- dead:${dead.length} -->\n## 失效的圖片／影片：${dead.length} 筆\n\n檢查時間：${stamp}（共檢查 ${urls.length} 個網址）\n\n`;
  md += dead.length ? table(dead) : "全部正常 🎉";
  if (unsure.length) md += `\n\n### 無法確認：${unsure.length} 筆\n這些可能是對方暫時擋掉了自動檢查（例如請求太頻繁），不一定真的壞了，建議自己開網站看一眼。\n\n${table(unsure)}`;
  if (dead.length) md += `\n\n---\n修好的方法：進網站管理模式，編輯該特效，換成新的網址，再「匯出全部資料」貼回 data.js。\n這個 Issue 會在下次檢查全部正常時自動關閉。`;
  fs.writeFileSync(path.join(ROOT, "report.md"), md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  console.log(`檢查 ${urls.length} 個網址：失效 ${dead.length} 筆、無法確認 ${unsure.length} 筆`);

  /* ---------- 同步 GitHub Issue ---------- */
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo || process.env.DRY_RUN) { console.log("（沒有 GitHub 權限或乾跑模式：不建立 Issue）"); return; }
  const api = (process.env.GITHUB_API_URL || "https://api.github.com") + `/repos/${repo}`;
  const call = async (p, method = "GET", body) => {
    const r = await fetch(api + p, { method, headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": UA }, body: body && JSON.stringify(body) });
    if (!r.ok) throw new Error(`GitHub API ${method} ${p} → ${r.status}`);
    return r.status === 204 ? null : r.json();
  };
  const open = (await call("/issues?state=open&per_page=100")).find(i => !i.pull_request && i.title.startsWith(MARK));
  if (dead.length) {
    const title = `${MARK} 有 ${dead.length} 張圖片／影片失效了`;
    if (!open) { const c = await call("/issues", "POST", { title, body: md }); console.log("已建立 Issue #" + c.number); }
    else {
      const old = ((open.body || "").match(/<!-- dead:(\d+) -->/) || [])[1];
      await call(`/issues/${open.number}`, "PATCH", { title, body: md });
      if (old !== String(dead.length)) await call(`/issues/${open.number}/comments`, "POST", { body: `最新檢查：失效從 ${old || "?"} 筆變成 ${dead.length} 筆，清單已更新。` });
      console.log("已更新 Issue #" + open.number);
    }
  } else if (open) {
    await call(`/issues/${open.number}/comments`, "POST", { body: "最新檢查：所有圖片／影片都恢復正常，自動關閉。" });
    await call(`/issues/${open.number}`, "PATCH", { state: "closed" });
    console.log("已關閉 Issue #" + open.number);
  }
}
main().catch(e => { console.error(e); process.exit(1); });
