// 網頁介面端到端測試：啟動模擬後端的伺服器，用 jsdom 操作真正的頁面。
// 需要 jsdom：  npm install --prefix /tmp/uitest jsdom
// 執行：        NODE_PATH=/tmp/uitest/node_modules node tests/ui_e2e.js
// 測已在跑的伺服器（例如 Docker 模擬模式）：
//   GNQT_E2E_BASE=http://127.0.0.1:8590 GNQT_E2E_PASSWORD=密碼 NODE_PATH=... node tests/ui_e2e.js
const assert = require("assert");
const path = require("path");
const { spawn } = require("child_process");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const PORT = 18000 + Math.floor(Math.random() * 1000);
const EXTERNAL = process.env.GNQT_E2E_BASE;
const BASE = EXTERNAL || `http://127.0.0.1:${PORT}`;
const AUTH = process.env.GNQT_E2E_PASSWORD
  ? { Authorization: "Basic " + Buffer.from("e2e:" + process.env.GNQT_E2E_PASSWORD).toString("base64") }
  : {};
const authFetch = (u, o = {}) => fetch(u, { ...o, headers: { ...(o.headers || {}), ...AUTH } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (fn()) return;
    await sleep(30);
  }
  throw new Error("timeout waiting for " + label);
}

async function main() {
  const tmp = require("fs").mkdtempSync(require("os").tmpdir() + "/gnqt-e2e-");
  if (!EXTERNAL) {
    // 先放兩篇經文進經文庫，測全文搜尋
    require("child_process").execFileSync("python3", ["-c",
      "import sys; sys.path.insert(0, '.'); from gnqt_library import Library; L = Library(sys.argv[1]);" +
      "L.create('般若波羅蜜多心經', '般若部', '觀自在菩薩，行深般若波羅蜜多時，照見五蘊皆空。\\n色即是空，空即是色。', '經');" +
      "L.create('金剛般若波羅蜜經', '般若部', '如是我聞。一時佛在舍衛國。凡所有相，皆是虛妄。', '經')",
      tmp + "/library"], { cwd: ROOT });
  }
  const srv = EXTERNAL ? { kill() {} } : spawn("python3", ["server.py", "--backend", "mock", "--mock-delay", "0.12", "--port", String(PORT), "--library-dir", tmp + "/library"], {
    cwd: ROOT, env: { ...process.env, GNQT_QUIET: "1", GNQT_RETRY_WAIT: "0.2" }, stdio: ["ignore", "pipe", "inherit"],
  });
  let queries = 0;
  const api = async (p, body) => {
    const r = await authFetch(BASE + p, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json", Origin: BASE }, body: JSON.stringify(body),
    });
    return r.json();
  };
  try {
    for (let i = 0; i < 100; i++) {
      try { await authFetch(BASE + "/api/config"); break; } catch (e) { await sleep(100); }
    }

    let html = await (await authFetch(BASE + "/")).text();
    // 把外部 script 換成內嵌內容（這樣受密碼保護時也能載入）
    for (const name of ["core.js", "app.js"]) {
      const code = await (await authFetch(BASE + "/" + name)).text();
      assert.ok(code.length > 100, name);
      html = html.replace(`<script src="/${name}"></script>`, () => `<script>${code}</script>`);
    }
    const dialogs = [];
    const printed = [];
    // jsdom 不支援下載連結的導覽，略過那個訊息
    const vc = new VirtualConsole();
    vc.on("jsdomError", (e) => { if (!/navigation/.test(e.message)) console.error(e); });
    vc.on("error", (...a) => console.error(...a));
    const openPage = () => new JSDOM(html, {
      url: BASE + "/",
      virtualConsole: vc,
      runScripts: "dangerously",
      pretendToBeVisual: true,
      beforeParse(win) {
        win.fetch = (u, o) => {
          if (String(u).includes("/api/query")) queries++;
          return authFetch(new URL(u, BASE), o);
        };
        win.AbortController = AbortController;
        win.GNQT_POLL_MS = 40;
        win.GNQT_SAVE_MS = 30;
        win.alert = (m) => dialogs.push(m);
        win.confirm = () => true;
        win.URL.createObjectURL = () => "blob:test";
        win.URL.revokeObjectURL = () => {};
        win.open = () => {
          const doc = { html: "", write(h) { this.html += h; }, open() { this.html = ""; }, close() { printed.push(this.html); } };
          return { document: doc, focus() {}, print() {}, close() {} };
        };
      },
    });
    const dom = openPage();
    let w = dom.window, d = w.document;
    let $ = (id) => d.getElementById(id);
    const set = (id, v) => { const el = $(id); el.value = v; el.dispatchEvent(new w.Event(el.tagName === "SELECT" ? "change" : "input")); };
    const click = (el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    const cards = () => [...d.querySelectorAll("#segments .segment")];
    const statuses = () => cards().map((c) => c.querySelector(".status").textContent);

    await waitFor(() => $("notebookSelect").options.length > 1, "notebooks");
    assert.match($("backendBadge").textContent, /模擬/);
    assert.strictEqual($("projectPick").value, "", "new unsaved project");
    assert.ok(!$("projectBar").hidden);

    // 0. 全文搜尋經文庫（繁簡都找）
    set("librarySearch", "色即是空");
    click($("librarySearchBtn"));
    await waitFor(() => d.querySelector("#searchResults mark"), "search results");
    assert.match($("searchResults").textContent, /出現在 1 篇/);
    assert.strictEqual(d.querySelector("#searchResults mark").textContent, "色即是空");
    const cfg0 = await api("/api/config");
    set("librarySearch", cfg0.convert ? "虚妄" : "虛妄");  // 有繁簡轉換時，用簡體也找得到繁體經文
    click($("librarySearchBtn"));
    await waitFor(() => /金剛般若/.test($("searchResults").textContent), "simplified search");
    click(d.querySelector("#searchResults .srhead button"));
    await waitFor(() => $("title").value === "金剛般若波羅蜜經", "load from search");
    assert.match($("sourceText").value, /凡所有相/);

    // 1. 分段（存到伺服器變成專案）
    set("title", "般若波羅蜜多心經");
    set("sourceText",
      "觀自在菩薩，行深般若波羅蜜多時，照見五蘊皆空，度一切苦厄。舍利子！色不異空，空不異色；色即是空，空即是色。受想行識，亦復如是。\n\n" +
      "舍利子，是諸法空相，不生不滅，不垢不淨，不增不減。");
    set("maxChars", "30");
    click($("doSegment"));
    assert.strictEqual(cards().length, 4, "segments after split");
    assert.match($("segCount").textContent, /共 4 段/);
    assert.match($("promptPreview").textContent, /般若波羅蜜多心經》第 1／4 段/);
    await waitFor(() => $("projectPick").value, "project created on server");
    const pid = $("projectPick").value;
    assert.match($("projectPick").selectedOptions[0].textContent, /般若波羅蜜多心經/);

    // 2. 調整：在游標處拆開、合併、移動、新增、刪除
    let ta = cards()[0].querySelector(".segtext");
    ta.selectionStart = ta.selectionEnd = 5;
    click(cards()[0].querySelector('[data-act="split"]'));
    assert.strictEqual(cards().length, 5);
    assert.strictEqual(cards()[0].querySelector(".segtext").value, "觀自在菩薩");
    click(cards()[0].querySelector('[data-act="merge"]'));
    assert.strictEqual(cards().length, 4);
    assert.ok(cards()[0].querySelector(".segtext").value.startsWith("觀自在菩薩\n"));
    const second = cards()[1].querySelector(".segtext").value;
    click(cards()[1].querySelector('[data-act="up"]'));
    assert.strictEqual(cards()[0].querySelector(".segtext").value, second);
    click(cards()[0].querySelector('[data-act="down"]'));
    assert.strictEqual(cards()[1].querySelector(".segtext").value, second);
    click($("addSegment"));
    assert.strictEqual(cards().length, 5);
    click(cards()[4].querySelector('[data-act="delete"]'));
    assert.strictEqual(cards().length, 4);

    // 3. 送出：沒選筆記本會提醒
    click($("runPending"));
    assert.match(dialogs.pop(), /筆記本/);
    set("notebookSelect", "mock-notebook-heart-sutra");
    // 讓第 3 段模擬失敗、第 4 段先被限流（伺服器會自動等一下再試）
    const t3 = cards()[2].querySelector(".segtext");
    const orig3 = t3.value;
    t3.value = orig3 + " #FAIL"; t3.dispatchEvent(new w.Event("input"));
    const t4 = cards()[3].querySelector(".segtext");
    const orig4 = t4.value;
    t4.value = orig4 + " #RATE"; t4.dispatchEvent(new w.Event("input"));
    set("concurrency", "2");
    click($("runPending"));
    assert.ok($("stopRun").disabled === false, "running");
    assert.ok(cards()[0].querySelector(".segtext").readOnly, "editing locked while running");
    await waitFor(() => /背景查詢/.test($("progressText").textContent), "server run shown");
    await waitFor(() => $("stopRun").disabled, "run finished");
    assert.deepStrictEqual(statuses(), ["完成", "完成", "失敗", "完成"]);
    assert.match(cards()[2].querySelector(".segerror").textContent, /模擬）查詢失敗/);
    assert.match($("progressText").textContent, /已完成 4／4 段，失敗 1 段/);
    assert.strictEqual(queries, 0, "queries go through the server, not the page");
    let sp = await api("/api/projects/" + pid);
    assert.strictEqual(sp.state.segments.filter((x) => x.answer).length, 3, "answers saved on the server");

    // 4. 修正後只重送未完成的那一段
    t3.value = orig3; t3.dispatchEvent(new w.Event("input"));
    t4.value = orig4; t4.dispatchEvent(new w.Event("input"));
    click($("runPending"));
    await waitFor(() => $("stopRun").disabled, "rerun finished");
    // 第 4 段經文改回原樣 → 也算「經文已改」，會一起重送
    assert.deepStrictEqual(statuses(), ["完成", "完成", "完成", "完成"]);
    assert.match($("progressText").textContent, /已完成 2／2 段/);

    // 5. 改了經文 → 標成可重送；只重送那一段
    const t1 = cards()[0].querySelector(".segtext");
    t1.value += "（改）"; t1.dispatchEvent(new w.Event("input"));
    assert.strictEqual(statuses()[0], "經文已改，可重送");
    click($("runPending"));
    await waitFor(() => $("stopRun").disabled, "stale rerun");
    assert.match($("progressText").textContent, /已完成 1／1 段/);

    // 6. 接續同一對話：每段回答的輪次遞增
    $("continueConversation").checked = true;
    $("continueConversation").dispatchEvent(new w.Event("change"));
    assert.ok($("concurrency").disabled);
    click($("runAll"));
    await waitFor(() => $("stopRun").disabled, "continue run");
    const answers = cards().map((c) => c.querySelector(".answer").value);
    answers.forEach((a, i) => assert.match(a, new RegExp("第 " + (i + 1) + " 輪"), a));

    // 7. 停止
    click($("runAll"));
    await waitFor(() => /背景查詢/.test($("progressText").textContent), "started");
    click($("stopRun"));
    await waitFor(() => $("stopRun").disabled && !$("runAll").disabled, "stop");
    assert.match($("progressText").textContent, /已停止/);
    sp = await api("/api/projects/" + pid);
    assert.strictEqual(sp.run.status, "stopped");
    assert.ok(sp.run.done < 4, "stopped early");

    // 8. 手動修改回答，合併成文章
    const a2 = cards()[1].querySelector(".answer");
    a2.value = "我自己改寫的第二段解說。[3]"; a2.dispatchEvent(new w.Event("input"));
    set("intro", "這是一篇測試前言。");
    click($("doMerge"));
    const art = $("article").value;
    assert.ok(art.startsWith("# 般若波羅蜜多心經\n\n這是一篇測試前言。\n\n## 第一段\n\n> 觀自在菩薩"), art.slice(0, 80));
    assert.match(art, /## 第四段/);
    assert.match(art, /我自己改寫的第二段解說。\n/);
    assert.doesNotMatch(art, /\[\d/);
    assert.match($("mergeNote").textContent, /已合併 4 段/);

    // 9. 下載、Word、列印成 PDF
    click($("downloadMd"));
    click($("downloadTxt"));
    click($("downloadDocx"));
    await waitFor(() => /已下載 Word/.test($("mergeNote").textContent), "docx " + $("mergeNote").textContent);
    click($("printPdf"));
    await waitFor(() => printed.length, "print window");
    assert.match(printed[0], /<h1>般若波羅蜜多心經<\/h1>/);
    assert.match(printed[0], /<blockquote>觀自在菩薩/);
    const cfg = await api("/api/config");
    assert.strictEqual($("exportVariant").querySelector('option[value="s"]').disabled, !cfg.convert);

    // 10. 存在 localStorage 和伺服器
    await sleep(300);
    const saved = JSON.parse(w.localStorage.getItem("gnqt.state.v1"));
    assert.strictEqual(saved.segments.length, 4);
    assert.strictEqual(saved.title, "般若波羅蜜多心經");
    assert.strictEqual(saved.notebookSelect, "mock-notebook-heart-sutra");
    assert.strictEqual(saved.article, art);
    sp = await api("/api/projects/" + pid);
    assert.strictEqual(sp.state.article, art, "article saved on the server");

    // 11. 另一台電腦（全新的瀏覽器）打開：直接接著這個專案
    const dom2 = openPage();
    const w2 = dom2.window, $2 = (id) => w2.document.getElementById(id);
    await waitFor(() => $2("projectPick").value === pid && $2("title").value, "second device opens project");
    assert.strictEqual(w2.document.querySelectorAll("#segments .segment").length, 4);
    assert.strictEqual($2("article").value, art);
    // 兩邊都改：後存的那邊收到衝突，換成最新內容
    $2("title").value = "心經（另一台改）"; $2("title").dispatchEvent(new w2.Event("input"));
    await sleep(300);
    set("intro", "第一台改前言");
    await waitFor(() => $("title").value === "心經（另一台改）", "conflict adopts newer version");
    assert.match($("projectNote").textContent, /別的裝置/);

    // 12. 關掉網頁，背景查詢照樣跑完
    click($2("runAll"));
    await waitFor(() => /背景查詢/.test($2("progressText").textContent), "background started");
    w2.close();
    for (let i = 0; i < 200; i++) {
      sp = await api("/api/projects/" + pid);
      if (sp.run.status === "done") break;
      await sleep(50);
    }
    assert.strictEqual(sp.run.status, "done", "finished with the page closed");
    assert.strictEqual(sp.run.done, 4);

    // 13. 新專案：依卷、品、科判分段，合併成章節
    click($("projectNew"));
    await waitFor(() => $("projectPick").value && $("projectPick").value !== pid && !$("title").value, "new project");
    set("title", "妙法蓮華經");
    set("sourceText", "妙法蓮華經卷第一\n序品第一\n如是我聞。一時佛住王舍城。\n方便品第二\n爾時世尊從三昧安詳而起。");
    set("segMode", "structure");
    set("maxChars", "300");
    click($("doSegment"));
    assert.strictEqual(cards().length, 2);
    assert.match($("segNote").textContent, /找到 3 個/);
    assert.strictEqual(cards()[1].querySelector(".segheading").textContent, "妙法蓮華經卷第一 方便品第二");
    click($("runPending"));
    await waitFor(() => $("stopRun").disabled && /已完成 2／2/.test($("progressText").textContent), "structure run");
    click($("doMerge"));
    assert.match($("article").value, /## 妙法蓮華經卷第一\n\n### 序品第一\n\n#### 第一段/);
    assert.match($("article").value, /### 方便品第二\n\n#### 第一段/);
    const list = await api("/api/projects");
    assert.strictEqual(list.projects.length, 2);

    // 14. 刪除專案 → 回到最近的另一個
    await sleep(200);
    click($("projectDelete"));
    await waitFor(() => $("projectPick").value === pid, "back to first project");
    assert.strictEqual((await api("/api/projects")).projects.length, 1);

    console.log("ui_e2e: all steps passed (" + queries + " queries sent)");
    w.close();
  } finally {
    srv.kill();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
