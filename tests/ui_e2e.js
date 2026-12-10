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
  const srv = EXTERNAL ? { kill() {} } : spawn("python3", ["server.py", "--backend", "mock", "--mock-delay", "0.05", "--port", String(PORT), "--library-dir", require("fs").mkdtempSync(require("os").tmpdir() + "/gnqt-e2e-") + "/library"], {
    cwd: ROOT, env: { ...process.env, GNQT_QUIET: "1" }, stdio: ["ignore", "pipe", "inherit"],
  });
  let queries = 0;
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
    // jsdom 不支援下載連結的導覽，略過那個訊息
    const vc = new VirtualConsole();
    vc.on("jsdomError", (e) => { if (!/navigation/.test(e.message)) console.error(e); });
    vc.on("error", (...a) => console.error(...a));
    const dom = new JSDOM(html, {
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
        win.alert = (m) => dialogs.push(m);
        win.confirm = () => true;
        win.URL.createObjectURL = () => "blob:test";
        win.URL.revokeObjectURL = () => {};
      },
    });
    const w = dom.window, d = w.document;
    const $ = (id) => d.getElementById(id);
    const set = (id, v) => { const el = $(id); el.value = v; el.dispatchEvent(new w.Event(el.tagName === "SELECT" ? "change" : "input")); };
    const click = (el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    const cards = () => [...d.querySelectorAll("#segments .segment")];
    const statuses = () => cards().map((c) => c.querySelector(".status").textContent);

    await waitFor(() => $("notebookSelect").options.length > 1, "notebooks");
    assert.match($("backendBadge").textContent, /模擬/);

    // 1. 分段
    set("title", "般若波羅蜜多心經");
    set("sourceText",
      "觀自在菩薩，行深般若波羅蜜多時，照見五蘊皆空，度一切苦厄。舍利子！色不異空，空不異色；色即是空，空即是色。受想行識，亦復如是。\n\n" +
      "舍利子，是諸法空相，不生不滅，不垢不淨，不增不減。");
    set("maxChars", "30");
    click($("doSegment"));
    assert.strictEqual(cards().length, 4, "segments after split");
    assert.match($("segCount").textContent, /共 4 段/);
    assert.match($("promptPreview").textContent, /般若波羅蜜多心經》第 1／4 段/);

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
    // 讓第 3 段模擬失敗
    const t3 = cards()[2].querySelector(".segtext");
    const orig3 = t3.value;
    t3.value = orig3 + " #FAIL"; t3.dispatchEvent(new w.Event("input"));
    set("concurrency", "2");
    click($("runPending"));
    assert.ok($("stopRun").disabled === false, "running");
    await waitFor(() => $("stopRun").disabled, "run finished");
    assert.deepStrictEqual(statuses(), ["完成", "完成", "失敗", "完成"]);
    assert.match(cards()[2].querySelector(".segerror").textContent, /模擬）查詢失敗/);
    assert.match($("progressText").textContent, /已完成 4／4 段，失敗 1 段/);
    assert.strictEqual(queries, 4);

    // 4. 修正後只重送未完成的那一段
    t3.value = orig3; t3.dispatchEvent(new w.Event("input"));
    click($("runPending"));
    await waitFor(() => $("stopRun").disabled, "rerun finished");
    assert.deepStrictEqual(statuses(), ["完成", "完成", "完成", "完成"]);
    assert.strictEqual(queries, 5);

    // 5. 改了經文 → 標成可重送；只重送那一段
    const t1 = cards()[0].querySelector(".segtext");
    t1.value += "（改）"; t1.dispatchEvent(new w.Event("input"));
    assert.strictEqual(statuses()[0], "經文已改，可重送");
    click($("runPending"));
    await waitFor(() => $("stopRun").disabled, "stale rerun");
    assert.strictEqual(queries, 6);

    // 6. 接續同一對話：每段回答的輪次遞增
    $("continueConversation").checked = true;
    $("continueConversation").dispatchEvent(new w.Event("change"));
    assert.ok($("concurrency").disabled);
    click($("runAll"));
    await waitFor(() => $("stopRun").disabled, "continue run");
    const answers = cards().map((c) => c.querySelector(".answer").value);
    answers.forEach((a, i) => assert.match(a, new RegExp("第 " + (i + 1) + " 輪"), a));
    assert.strictEqual(queries, 10);

    // 7. 停止
    click($("runAll"));
    click($("stopRun"));
    await waitFor(() => $("stopRun").disabled, "stop");
    assert.match($("progressText").textContent, /已停止/);
    assert.ok(queries <= 12);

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

    // 9. 下載按鈕不出錯
    click($("downloadMd"));
    click($("downloadTxt"));

    // 10. 狀態存在 localStorage，重新整理後還在
    await sleep(300);
    const saved = JSON.parse(w.localStorage.getItem("gnqt.state.v1"));
    assert.strictEqual(saved.segments.length, 4);
    assert.strictEqual(saved.title, "般若波羅蜜多心經");
    assert.strictEqual(saved.notebookSelect, "mock-notebook-heart-sutra");
    assert.strictEqual(saved.article, art);

    console.log("ui_e2e: all steps passed (" + queries + " queries sent)");
    w.close();
  } finally {
    srv.kill();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
