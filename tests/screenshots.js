// 六個主題的畫面截圖（主頁＋管理頁），給 GitHub Actions 用。
// 需要 Playwright 與 Chromium：npm install playwright && npx playwright install chromium
// 執行：node tests/screenshots.js 輸出資料夾
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.resolve(process.argv[2] || "screenshots");
const PORT = 18590;
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = "shots";
const AUTH = { Authorization: "Basic " + Buffer.from("admin:" + PASSWORD).toString("base64") };
const THEMES = ["xuan", "celadon", "lotus", "ink", "sandal", "night"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SUTRA = `般若波羅蜜多心經

觀自在菩薩，行深般若波羅蜜多時，照見五蘊皆空，度一切苦厄。

舍利子！色不異空，空不異色；色即是空，空即是色。受想行識，亦復如是。

舍利子！是諸法空相，不生不滅，不垢不淨，不增不減。是故空中無色，無受想行識；無眼耳鼻舌身意；無色聲香味觸法。`;

async function api(p, body, raw) {
  const opts = { method: "POST", headers: { ...AUTH } };
  if (raw) { opts.body = raw; opts.headers["Content-Type"] = "application/octet-stream"; }
  else { opts.body = JSON.stringify(body); opts.headers["Content-Type"] = "application/json"; }
  const r = await fetch(BASE + p, opts);
  if (!r.ok) throw new Error(p + " " + r.status + " " + (await r.text()));
  return r.json();
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "gnqt-shots-")) + "/library";
  const srv = spawn("python3", ["server.py", "--backend", "mock", "--mock-delay", "0.05", "--port", String(PORT), "--library-dir", lib], {
    cwd: ROOT, env: { ...process.env, GNQT_QUIET: "1", GNQT_ADMIN_PASSWORD: PASSWORD }, stdio: "inherit",
  });
  const browser = await chromium.launch();
  try {
    for (let i = 0; i < 100; i++) {
      try { await fetch(BASE + "/healthz"); break; } catch (e) { await sleep(100); }
    }
    const up = (p, t) => api("/api/admin/library/upload?path=" + encodeURIComponent(p), null, Buffer.from(t));
    await up("般若部/01 般若波羅蜜多心經.txt", SUTRA);
    await up("般若部/02 金剛般若波羅蜜經.txt", "如是我聞：一時，佛在舍衛國祇樹給孤獨園，與大比丘眾千二百五十人俱。");
    await up("中觀/中論.txt", "不生亦不滅，不常亦不斷，不一亦不異，不來亦不出。");
    await up("中觀/大智度論.txt", "大智度初序品中緣起義釋論第一。");
    await api("/api/admin/accounts/add", { name: "main", label: "個人帳號", cookies: "Cookie: SID=x; HSID=y" });
    await api("/api/admin/accounts/add", { name: "temple", label: "精舍帳號", cookies: "Cookie: SID=x; HSID=y" });

    for (const theme of THEMES) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, locale: "zh-TW", httpCredentials: { username: "admin", password: PASSWORD } });
      await ctx.addInitScript((t) => localStorage.setItem("gnqt.theme", t), theme);
      const page = await ctx.newPage();
      page.on("dialog", (d) => d.accept());
      await page.goto(BASE + "/");
      await page.waitForSelector("#libraryPick optgroup", { state: "attached" });
      const id = await page.$eval("#libraryPick", (s) => [...s.options].find((o) => /心經/.test(o.textContent)).value);
      await page.selectOption("#libraryPick", id);
      await page.click("#libraryLoad");
      await page.waitForFunction(() => document.getElementById("sourceText").value.includes("觀自在"));
      await page.click("#doSegment");
      await page.selectOption("#notebookSelect", "mock-notebook-heart-sutra");
      await page.click("#runAll");
      await page.waitForFunction(() => {
        const st = [...document.querySelectorAll("#segments .status")];
        return st.length && st.every((e) => e.classList.contains("done"));
      }, null, { timeout: 30000 });
      await page.click("#doMerge");
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: path.join(OUT, `${theme}-main.png`) });
      await page.screenshot({ path: path.join(OUT, `${theme}-main-full.png`), fullPage: true });
      await page.goto(BASE + "/admin");
      await page.waitForSelector("#libTree .folder");
      await page.waitForSelector("#accountList table");
      await page.screenshot({ path: path.join(OUT, `${theme}-admin.png`) });
      await page.screenshot({ path: path.join(OUT, `${theme}-admin-full.png`), fullPage: true });
      await ctx.close();
      console.log("screenshots:", theme);
    }
  } finally {
    await browser.close();
    srv.kill();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
