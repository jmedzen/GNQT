// 管理頁、經文庫、多帳號與主題的端到端測試（模擬後端 + jsdom）。
// 執行：NODE_PATH=/tmp/uitest/node_modules node tests/ui_admin_e2e.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const PORT = 19000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = "e2e-admin";
const AUTH = { Authorization: "Basic " + Buffer.from("admin:" + PASSWORD).toString("base64") };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (fn()) return;
    await sleep(30);
  }
  throw new Error("timeout waiting for " + label);
}

async function page(route, scripts, withAuth) {
  const hdr = withAuth ? AUTH : {};
  let html = await (await fetch(BASE + route, { headers: hdr })).text();
  for (const name of scripts) {
    const code = await (await fetch(BASE + "/" + name, { headers: hdr })).text();
    assert.ok(code.length > 100, name);
    html = html.replace(`<script src="/${name}"></script>`, () => `<script>${code}</script>`);
  }
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => console.error(e));
  vc.on("error", (...a) => console.error(...a));
  const dialogs = [];
  const dom = new JSDOM(html, {
    url: BASE + route, virtualConsole: vc, runScripts: "dangerously", pretendToBeVisual: true,
    beforeParse(win) {
      win.fetch = (u, o = {}) => fetch(new URL(u, BASE), { ...o, headers: { ...(o.headers || {}), ...hdr } });
      win.alert = (m) => dialogs.push(m);
      win.confirm = () => true;
      win.prompt = () => "改過的名字";
      win.GNQT_POLL_MS = 40;
    },
  });
  return { dom, w: dom.window, d: dom.window.document, dialogs };
}

async function main() {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "gnqt-admin-e2e-")) + "/library";
  const srv = spawn("python3", ["server.py", "--backend", "mock", "--mock-delay", "0.02", "--port", String(PORT), "--library-dir", lib], {
    cwd: ROOT, env: { ...process.env, GNQT_QUIET: "1", GNQT_ADMIN_PASSWORD: PASSWORD }, stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    for (let i = 0; i < 100; i++) {
      try { await fetch(BASE + "/healthz"); break; } catch (e) { await sleep(100); }
    }

    // ---------------- 管理頁
    const A = await page("/admin", ["theme.js", "admin.js"], true);
    const $ = (id) => A.d.getElementById(id);
    const click = (el) => el.dispatchEvent(new A.w.MouseEvent("click", { bubbles: true }));
    await waitFor(() => /還沒有帳號/.test($("accountList").textContent), "empty accounts");
    await waitFor(() => /經文庫是空的/.test($("libCount").textContent), "empty library");

    // 主題：六個選項，換了會套用並記住
    const pick = A.d.querySelector("select.themepick");
    assert.strictEqual(pick.querySelectorAll("option").length, 6);
    assert.strictEqual(pick.querySelectorAll("optgroup").length, 2);
    pick.value = "night"; pick.dispatchEvent(new A.w.Event("change"));
    assert.strictEqual(A.d.documentElement.getAttribute("data-theme"), "night");
    assert.strictEqual(A.w.localStorage.getItem("gnqt.theme"), "night");

    // 上傳：資料夾裡兩個文字檔 + 一個圖檔（會略過），其中一個是 UTF-16
    const heart = "般若波羅蜜多心經\n\n觀自在菩薩，行深般若波羅蜜多時，照見五蘊皆空。";
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("如是我聞：一時，佛在舍衛國。", "utf16le")]);
    const F = (data, name) => new A.w.File([new Uint8Array(data)], name);
    await A.w.GNQTAdmin.uploadAll([
      { file: F(Buffer.from(heart), "心經.txt"), path: "般若部/心經.txt" },
      { file: F(utf16, "02 金剛經.md"), path: "般若部/02 金剛經.md" },
      { file: F(Buffer.from("x"), "cover.jpg"), path: "般若部/cover.jpg" },
    ]);
    const log = $("uploadLog").textContent;
    assert.match(log, /略過 1 個/);
    assert.match(log, /utf-16/);
    assert.match(log, /新增 2/);
    const items = A.w.GNQTAdmin.items();
    assert.strictEqual(items.length, 2);
    assert.deepStrictEqual(items.map((i) => i.folder), ["般若部", "般若部"]);
    assert.match($("libTree").textContent, /心經/);

    // 帳號：貼 cURL 登入兩個帳號
    async function addAccount(name, label, cookies) {
      $("accName").value = name; $("accLabel").value = label; $("accCookies").value = cookies;
      click($("accAdd"));
      await waitFor(() => !$("accAdd").disabled, "add " + name);
    }
    await addAccount("main", "", "curl 'https://notebooklm.google.com/' -H 'accept: */*'");
    assert.match($("accNote").textContent, /找不到 Google 登入|請確認/);
    assert.notStrictEqual($("accCookies").value, "", "failed login keeps the pasted text");
    await addAccount("main", "", "curl 'https://notebooklm.google.com/' -b 'SID=secret1; HSID=secret2; SSID=x'");
    assert.match($("accNote").textContent, /已登入「main」/);
    assert.strictEqual($("accCookies").value, "", "pasted cookies are cleared");
    await addAccount("temple", "精舍帳號", "Cookie: SID=a; APISID=b; SAPISID=c");
    await waitFor(() => $("accountList").querySelectorAll("tr").length === 3, "two account rows");
    const html = A.d.body.innerHTML;
    assert.doesNotMatch(html, /secret1|secret2/, "cookies never shown back");
    assert.match($("accountList").textContent, /mock-temple@example.com/);
    // main 是第一個，所以是預設；把 temple 設為預設
    const rowOf = (n) => [...$("accountList").querySelectorAll("tr")].find((tr) => tr.cells[0].textContent === n);
    assert.ok(rowOf("main").querySelector(".badge.ok"), "first account is the default");
    click([...rowOf("temple").querySelectorAll("button")].find((b) => b.textContent === "設為預設"));
    const isActive = (n) => !!rowOf(n).querySelector(".badge.ok");
    await waitFor(() => isActive("temple") && !isActive("main"), "temple active");
    click([...rowOf("temple").querySelectorAll("button")].find((b) => b.textContent === "檢查登入"));
    await waitFor(() => /登入有效/.test($("loginResult").textContent), "check login");
    A.w.close();

    // ---------------- 主頁：從經文庫載入、選帳號
    const M = await page("/", ["theme.js", "core.js", "app.js"], false);
    const m = (id) => M.d.getElementById(id);
    await waitFor(() => m("libraryPick").querySelector("optgroup"), "library options");
    assert.strictEqual(m("libraryPick").querySelector("optgroup").label, "般若部");
    await waitFor(() => !m("accountWrap").hidden, "account picker shown");
    assert.strictEqual(m("accountSelect").value, "temple");
    assert.match(m("accountSelect").textContent, /精舍帳號（預設）/);
    await waitFor(() => /（temple）/.test(m("notebookSelect").textContent), "notebooks for default account");
    m("accountSelect").value = "main"; m("accountSelect").dispatchEvent(new M.w.Event("change"));
    await waitFor(() => /（main）/.test(m("notebookSelect").textContent), "notebooks for main");

    const first = [...m("libraryPick").options].find((o) => o.value && /心經/.test(o.textContent));
    assert.match(m("libraryPick").querySelector("optgroup").textContent, /金剛經[\s\S]*心經/, "library order kept");
    m("libraryPick").value = first.value;
    M.d.getElementById("libraryLoad").dispatchEvent(new M.w.MouseEvent("click", { bubbles: true }));
    await waitFor(() => m("sourceText").value.includes("觀自在菩薩"), "text loaded from library");
    assert.strictEqual(m("title").value, "心經");
    assert.strictEqual(M.d.querySelectorAll("select.themepick option").length, 6);

    // 查詢時帶上選的帳號，管理頁的查詢紀錄看得到
    const r = await fetch(BASE + "/api/query", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ notebook_id: "mock-notebook-heart-sutra", prompt: "測試", account: "main" }) });
    assert.strictEqual(r.status, 202);
    const jobs = await (await fetch(BASE + "/api/admin/jobs", { headers: AUTH })).json();
    assert.ok(JSON.stringify(jobs).includes('"account":"main"') || JSON.stringify(jobs).includes('"account": "main"'), JSON.stringify(jobs).slice(0, 200));
    M.w.close();
    console.log("ui_admin_e2e: all steps passed");
  } finally {
    srv.kill();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
