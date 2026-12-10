/* GNQT 網頁介面 */
(function () {
  "use strict";
  var G = window.GNQT;
  var STORE_KEY = "gnqt.state.v1";
  var $ = function (id) { return document.getElementById(id); };

  // ------------------------------------------------------------ 狀態
  var state = load() || freshState();
  var running = false;
  var stopRequested = false;
  var controllers = [];

  function freshState() {
    return {
      title: "",
      sourceText: "",
      segMode: "paragraph",
      maxChars: 300,
      delimiter: "|",
      notebookSelect: "",
      notebookId: "",
      promptTemplate: G.DEFAULT_PROMPT,
      continueConversation: false,
      concurrency: "1",
      headingStyle: "number",
      includeOriginal: true,
      stripCitations: true,
      intro: "",
      article: "",
      segments: [],
    };
  }

  function uid() {
    return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  }

  function newSegment(text) {
    return { id: uid(), text: text || "", answer: "", status: "idle", error: "", answeredText: "", conversationId: "" };
  }

  function load() {
    try {
      var s = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      if (!s || !Array.isArray(s.segments)) return null;
      s.segments.forEach(function (seg) { if (seg.status === "running") seg.status = seg.answer ? "done" : "idle"; });
      return Object.assign(freshState(), s);
    } catch (e) { return null; }
  }

  var saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* 空間不足時略過 */ }
    }, 200);
  }

  // ------------------------------------------------------------ 表單 <-> 狀態
  var FIELDS = {
    title: "value", sourceText: "value", segMode: "value", maxChars: "value", delimiter: "value",
    notebookId: "value", promptTemplate: "value", continueConversation: "checked",
    concurrency: "value", headingStyle: "value", includeOriginal: "checked",
    stripCitations: "checked", intro: "value", article: "value",
  };

  function bindFields() {
    Object.keys(FIELDS).forEach(function (k) {
      var el = $(k), prop = FIELDS[k];
      el[prop] = state[k];
      var ev = prop === "checked" || el.tagName === "SELECT" ? "change" : "input";
      el.addEventListener(ev, function () {
        state[k] = el[prop];
        save();
        onFieldChange(k);
      });
    });
  }

  function onFieldChange(k) {
    if (k === "segMode") $("delimiterWrap").hidden = state.segMode !== "delimiter";
    if (k === "sourceText") updateSourceCount();
    if (k === "promptTemplate" || k === "title") updatePreview();
    if (k === "continueConversation") $("concurrency").disabled = state.continueConversation;
  }

  function updateSourceCount() {
    var n = G.len(G.normalize(state.sourceText).replace(/\s/g, ""));
    $("sourceCount").textContent = n ? "共 " + n + " 字" : "";
  }

  // ------------------------------------------------------------ 後端
  function api(path, body, signal) {
    var opts = { headers: {} , signal: signal };
    if (body !== undefined) {
      opts.method = "POST";
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    return fetch(path, opts).then(function (r) {
      return r.json().catch(function () { return { error: "伺服器回應無法解讀（HTTP " + r.status + "）" }; })
        .then(function (data) {
          if (!r.ok || data.error) {
            var err = new Error(data.error || "HTTP " + r.status);
            err.hint = data.hint;
            throw err;
          }
          return data;
        });
    });
  }

  // 送出查詢後輪詢結果。每個請求都很短，經過 Cloudflare 等代理也不會逾時。
  function sleep(ms, signal) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener("abort", function () {
        clearTimeout(t);
        var e = new Error("aborted"); e.name = "AbortError"; reject(e);
      });
    });
  }

  function queryJob(body, signal) {
    var pollMs = window.GNQT_POLL_MS || 1500;
    return api("/api/query", body, signal).then(function poll(job) {
      if (job.status === "done") return job;
      if (job.status === "error") {
        var err = new Error(job.error || "查詢失敗");
        err.hint = job.hint;
        throw err;
      }
      return sleep(pollMs, signal).then(function () {
        return api("/api/jobs/" + encodeURIComponent(job.id), undefined, signal);
      }).then(poll);
    });
  }

  function loadConfig() {
    api("/api/config").then(function (cfg) {
      var b = $("backendBadge");
      if (cfg.backend === "mock") { b.textContent = "模擬模式（不會真的查詢）"; b.className = "badge warn"; }
      else { b.textContent = "Gemini Notebook（nlm）"; b.className = "badge ok"; }
      if (cfg.admin_enabled) $("adminLink").hidden = false;
    }).catch(function () {
      $("backendBadge").textContent = "連不到本機伺服器";
      $("backendBadge").className = "badge bad";
    });
  }

  function loadNotebooks() {
    var sel = $("notebookSelect");
    var errEl = $("notebookError");
    sel.innerHTML = "";
    sel.appendChild(option("", "（讀取中…）"));
    errEl.hidden = true;
    var acct = state.account ? "?account=" + encodeURIComponent(state.account) : "";
    api("/api/notebooks" + acct).then(function (data) {
      sel.innerHTML = "";
      sel.appendChild(option("", data.notebooks.length ? "（請選擇筆記本）" : "（沒有筆記本）"));
      data.notebooks.forEach(function (nb) {
        var label = nb.title + (nb.source_count != null ? "（" + nb.source_count + " 個來源）" : "");
        sel.appendChild(option(nb.id, label));
      });
      if (state.notebookSelect) sel.value = state.notebookSelect;
      if (sel.value !== state.notebookSelect) state.notebookSelect = "";
      updatePreview();
    }).catch(function (e) {
      sel.innerHTML = "";
      sel.appendChild(option("", "（無法讀取筆記本清單）"));
      errEl.textContent = "讀取筆記本清單失敗：" + e.message + (e.hint ? "　" + e.hint : "") + "　也可以直接在右邊輸入筆記本 ID。";
      errEl.hidden = false;
    });
  }

  // ------------------------------------------------------------ Google 帳號
  function loadAccounts() {
    return api("/api/accounts").then(function (data) {
      var sel = $("accountSelect");
      sel.innerHTML = "";
      var list = data.accounts || [];
      var names = list.map(function (a) { return a.name; });
      if (state.account && names.indexOf(state.account) < 0) state.account = "";
      list.forEach(function (a) {
        sel.appendChild(option(a.name, a.label + (a.active ? "（預設）" : "")));
      });
      // 沒有自己選過就跟著管理頁的預設帳號走（不記下來，預設改了也會跟著變）
      var act = list.filter(function (a) { return a.active; })[0];
      sel.value = state.account || (act ? act.name : "");
      $("accountWrap").hidden = list.length < 2;
    }).catch(function () { $("accountWrap").hidden = true; });
  }

  // ------------------------------------------------------------ 經文庫
  function folderLabel(folder) { return folder ? folder : "（最上層）"; }

  function loadLibrary() {
    var sel = $("libraryPick");
    var note = $("libraryNote");
    sel.innerHTML = "";
    sel.appendChild(option("", "（讀取中…）"));
    note.hidden = true;
    api("/api/library").then(function (data) {
      sel.innerHTML = "";
      if (!data.items.length) {
        sel.appendChild(option("", "（經文庫是空的）"));
        note.textContent = "經文庫還沒有經文。到「管理與經文庫」頁面上傳，或直接在下面貼上經文。";
        note.hidden = false;
        return;
      }
      sel.appendChild(option("", "（請選擇經文，共 " + data.items.length + " 篇）"));
      var groupsByFolder = {};
      data.items.forEach(function (it) {
        var group = groupsByFolder[it.folder];
        if (!group) {
          group = groupsByFolder[it.folder] = document.createElement("optgroup");
          group.label = folderLabel(it.folder);
          sel.appendChild(group);
        }
        group.appendChild(option(it.id, it.title + "（" + it.type + "，" + it.chars + " 字）"));
      });
      if (state.libraryId) sel.value = state.libraryId;
    }).catch(function (e) {
      sel.innerHTML = "";
      sel.appendChild(option("", "（無法讀取經文庫）"));
      note.textContent = "讀取經文庫失敗：" + e.message;
      note.hidden = false;
    });
  }

  function loadFromLibrary() {
    var id = $("libraryPick").value;
    if (!id) { alertMsg("請先從清單選一篇經文。"); return; }
    if (state.sourceText.trim() && !confirm("載入後會取代目前的經文（已分好的段落和回答不會動，要重新按「分段」）。確定嗎？")) return;
    api("/api/library/" + encodeURIComponent(id)).then(function (it) {
      state.libraryId = it.id;
      state.title = it.title; $("title").value = it.title;
      state.sourceText = it.text; $("sourceText").value = it.text;
      save(); updateSourceCount(); updatePreview();
      $("libraryNote").textContent = "已載入「" + it.title + "」，可以按「分段」了。";
      $("libraryNote").hidden = false;
    }).catch(function (e) { alertMsg("載入失敗：" + e.message); });
  }

  function option(value, label) {
    var o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    return o;
  }

  function notebookId() {
    return (state.notebookId || "").trim() || state.notebookSelect;
  }

  // ------------------------------------------------------------ 分段
  function doSegment() {
    var parts = G.segment(state.sourceText, {
      mode: state.segMode, maxChars: Number(state.maxChars), delimiter: state.delimiter,
    });
    if (!parts.length) { alertMsg("請先貼上經文。"); return; }
    var hasAnswers = state.segments.some(function (s) { return s.answer; });
    if (hasAnswers && !confirm("重新分段會清掉目前各段的回答，確定嗎？")) return;
    state.segments = parts.map(newSegment);
    save();
    renderSegments();
    updatePreview();
  }

  function promptFor(i) {
    var segs = state.segments;
    return G.renderPrompt(state.promptTemplate, {
      segment: segs[i].text,
      index: i + 1,
      total: segs.length,
      title: state.title || "（未命名）",
      prev: i > 0 ? segs[i - 1].text : "",
      next: i < segs.length - 1 ? segs[i + 1].text : "",
    });
  }

  function updatePreview() {
    $("promptPreview").textContent = state.segments.length ? promptFor(0) : "（分段後才會顯示）";
  }

  // ------------------------------------------------------------ 段落清單
  function renderSegments() {
    var list = $("segments");
    list.innerHTML = "";
    var tpl = $("segmentTemplate");
    state.segments.forEach(function (seg, i) {
      var li = tpl.content.firstElementChild.cloneNode(true);
      li.dataset.id = seg.id;
      li.querySelector(".segtext").value = seg.text;
      li.querySelector(".answer").value = seg.answer;
      li.querySelector(".segtext").addEventListener("input", function (e) {
        seg.text = e.target.value;
        save();
        updateCard(seg);
        if (i === 0) updatePreview();
      });
      li.querySelector(".answer").addEventListener("input", function (e) {
        seg.answer = e.target.value;
        if (seg.answer && seg.status !== "running") { seg.status = "done"; seg.error = ""; if (!seg.answeredText) seg.answeredText = seg.text; }
        save();
        updateCard(seg);
      });
      li.querySelectorAll("button[data-act]").forEach(function (btn) {
        btn.addEventListener("click", function () { segmentAction(btn.dataset.act, seg.id, li); });
      });
      list.appendChild(li);
      updateCard(seg, li, i);
    });
    updateCounts();
  }

  function cardFor(seg) {
    return document.querySelector('.segment[data-id="' + seg.id + '"]');
  }

  function updateCard(seg, li, i) {
    li = li || cardFor(seg);
    if (!li) return;
    if (i === undefined) i = state.segments.indexOf(seg);
    li.querySelector(".segno").textContent = "第 " + (i + 1) + " 段";
    li.querySelector(".segchars").textContent = G.len(seg.text.replace(/\s/g, "")) + " 字";
    var st = li.querySelector(".status");
    var stale = seg.status === "done" && seg.answeredText && seg.answeredText !== seg.text;
    var labels = { idle: "未送出", running: "查詢中…", done: stale ? "經文已改，可重送" : "完成", error: "失敗" };
    st.textContent = labels[seg.status] || seg.status;
    st.className = "status " + (stale ? "stale" : seg.status);
    li.classList.toggle("is-running", seg.status === "running");
    var errEl = li.querySelector(".segerror");
    errEl.hidden = seg.status !== "error";
    errEl.textContent = seg.error || "";
    var ans = li.querySelector(".answer");
    if (document.activeElement !== ans && ans.value !== seg.answer) ans.value = seg.answer;
    li.querySelector('[data-act="run"]').disabled = running;
    ["up", "down", "split", "merge", "delete"].forEach(function (a) {
      li.querySelector('[data-act="' + a + '"]').disabled = running;
    });
    li.querySelector('[data-act="up"]').disabled = running || i === 0;
    li.querySelector('[data-act="down"]').disabled = running || i === state.segments.length - 1;
    li.querySelector('[data-act="merge"]').disabled = running || i === state.segments.length - 1;
  }

  function updateCounts() {
    var segs = state.segments;
    var done = segs.filter(function (s) { return s.status === "done"; }).length;
    $("segCount").textContent = segs.length ? "共 " + segs.length + " 段，已完成 " + done + " 段" : "尚未分段";
  }

  function segmentAction(act, id, li) {
    var segs = state.segments;
    var i = segs.findIndex(function (s) { return s.id === id; });
    if (i < 0) return;
    var seg = segs[i];
    if (act === "run") { runQueue([seg.id]); return; }
    if (act === "up" && i > 0) { segs.splice(i - 1, 0, segs.splice(i, 1)[0]); }
    else if (act === "down" && i < segs.length - 1) { segs.splice(i + 1, 0, segs.splice(i, 1)[0]); }
    else if (act === "delete") {
      if ((seg.text.trim() || seg.answer.trim()) && !confirm("確定刪除第 " + (i + 1) + " 段？")) return;
      segs.splice(i, 1);
    } else if (act === "merge" && i < segs.length - 1) {
      var next = segs[i + 1];
      var joiner = /\n$/.test(seg.text) ? "" : "\n";
      seg.text = seg.text + joiner + next.text;
      seg.answer = [seg.answer, next.answer].filter(function (a) { return a.trim(); }).join("\n\n");
      seg.status = seg.answer ? "done" : "idle";
      seg.answeredText = seg.answer ? "(merged)" : "";  // 標示「經文已改，可重送」
      seg.error = "";
      segs.splice(i + 1, 1);
    } else if (act === "split") {
      var ta = li.querySelector(".segtext");
      var pos = ta.selectionStart;
      var chars = seg.text;
      if (!pos || pos >= chars.length) { alertMsg("請先在這一段的經文裡，把游標放在要拆開的位置。"); return; }
      var a = chars.slice(0, pos).trim(), b = chars.slice(pos).trim();
      if (!a || !b) { alertMsg("拆開後兩段都要有文字。"); return; }
      seg.text = a;
      if (seg.answer) seg.answeredText = "(split)";
      var nseg = newSegment(b);
      segs.splice(i + 1, 0, nseg);
    }
    save();
    renderSegments();
    updatePreview();
  }

  // ------------------------------------------------------------ 送出查詢
  function needsRun(seg) {
    if (!seg.text.trim()) return false;
    if (seg.status !== "done") return true;
    return seg.answeredText && seg.answeredText !== seg.text;
  }

  function setRunning(on) {
    running = on;
    $("runPending").disabled = on;
    $("runAll").disabled = on;
    $("stopRun").disabled = !on;
    $("doSegment").disabled = on;
    $("addSegment").disabled = on;
    $("progress").hidden = !on && !$("progress").value;
    state.segments.forEach(function (s) { updateCard(s); });
  }

  function runQueue(ids) {
    if (running) return;
    var nb = notebookId();
    if (!nb) { alertMsg("請先選擇筆記本，或輸入筆記本 ID。"); $("notebookSelect").focus(); return; }
    if (!ids.length) { alertMsg("沒有需要送出的段落。"); return; }

    var queue = ids.slice();
    var total = queue.length, finished = 0, failed = 0;
    var continueConv = state.continueConversation;
    var workers = continueConv ? 1 : Math.max(1, Number(state.concurrency) || 1);
    var conversationId = "";
    stopRequested = false;
    controllers = [];
    setRunning(true);
    var prog = $("progress");
    prog.max = total; prog.value = 0; prog.hidden = false;
    progressText();

    function progressText() {
      $("progressText").textContent = "已完成 " + finished + "／" + total + " 段" + (failed ? "，失敗 " + failed + " 段" : "");
    }

    function next() {
      if (stopRequested || !queue.length) return Promise.resolve();
      var id = queue.shift();
      var seg = state.segments.find(function (s) { return s.id === id; });
      if (!seg) return next();
      var i = state.segments.indexOf(seg);
      var sentText = seg.text;
      seg.status = "running"; seg.error = "";
      updateCard(seg); updateCounts();
      var ctrl = new AbortController();
      controllers.push(ctrl);
      return queryJob({
        notebook_id: nb,
        account: state.account || "",
        prompt: promptFor(i),
        conversation_id: continueConv ? conversationId || null : null,
        new_conversation: !(continueConv && conversationId),
      }, ctrl.signal).then(function (res) {
        seg.answer = res.answer;
        seg.answeredText = sentText;
        seg.conversationId = res.conversation_id || "";
        seg.status = "done";
        if (continueConv && res.conversation_id) conversationId = res.conversation_id;
      }).catch(function (e) {
        seg.status = e.name === "AbortError" ? (seg.answer ? "done" : "idle") : "error";
        seg.error = e.name === "AbortError" ? "" : e.message + (e.hint ? "　" + e.hint : "");
        if (seg.status === "error") failed += 1;
      }).then(function () {
        finished += 1;
        prog.value = finished;
        progressText();
        save();
        updateCard(seg); updateCounts();
        return next();
      });
    }

    var pool = [];
    for (var w = 0; w < workers; w++) pool.push(next());
    Promise.all(pool).then(function () {
      setRunning(false);
      if (stopRequested) $("progressText").textContent += "（已停止）";
      else if (!failed) $("progressText").textContent += "。可以到第 3 步合併成文章。";
    });
  }

  function runPending() {
    runQueue(state.segments.filter(needsRun).map(function (s) { return s.id; }));
  }

  function runAll() {
    var done = state.segments.some(function (s) { return s.answer; });
    if (done && !confirm("全部重新送出會覆蓋現有的回答，確定嗎？")) return;
    runQueue(state.segments.filter(function (s) { return s.text.trim(); }).map(function (s) { return s.id; }));
  }

  function stopRun() {
    stopRequested = true;
    controllers.forEach(function (c) { try { c.abort(); } catch (e) { /* ignore */ } });
  }

  // ------------------------------------------------------------ 合併與下載
  function doMerge() {
    var segs = state.segments;
    if (!segs.length) { alertMsg("還沒有段落。"); return; }
    var missing = segs.filter(function (s) { return !s.answer.trim(); }).length;
    state.article = G.mergeArticle(segs, {
      title: state.title,
      intro: state.intro,
      headingStyle: state.headingStyle,
      includeOriginal: state.includeOriginal,
      stripCitations: state.stripCitations,
    });
    $("article").value = state.article;
    $("mergeNote").textContent = missing
      ? "注意：有 " + missing + " 段還沒有回答，已略過。"
      : "已合併 " + segs.length + " 段。";
    save();
  }

  function fileName(ext) {
    var base = (state.title || "經文解說").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 60);
    return base + ext;
  }

  function download(name, text, type) {
    var blob = new Blob([text], { type: type + ";charset=utf-8" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  function articleText() {
    if (!state.article.trim()) doMerge();
    return state.article;
  }

  // ------------------------------------------------------------ 專案匯出入
  function exportProject() {
    download(fileName(".gnqt.json"), JSON.stringify(state, null, 2), "application/json");
  }

  function importProject(file) {
    var r = new FileReader();
    r.onload = function () {
      try {
        var s = JSON.parse(r.result);
        if (!s || !Array.isArray(s.segments)) throw new Error("格式不對");
        state = Object.assign(freshState(), s);
        state.segments.forEach(function (seg) { if (!seg.id) seg.id = uid(); if (seg.status === "running") seg.status = "idle"; });
        save();
        initFromState();
      } catch (e) { alertMsg("無法匯入：" + e.message); }
    };
    r.readAsText(file, "utf-8");
  }

  function alertMsg(m) { window.alert(m); }

  // ------------------------------------------------------------ 啟動
  function initFromState() {
    Object.keys(FIELDS).forEach(function (k) { $(k)[FIELDS[k]] = state[k]; onFieldChange(k); });
    $("notebookSelect").value = state.notebookSelect;
    renderSegments();
    updatePreview();
  }

  bindFields();
  initFromState();

  $("notebookSelect").addEventListener("change", function (e) { state.notebookSelect = e.target.value; save(); });
  $("refreshNotebooks").addEventListener("click", loadNotebooks);
  $("doSegment").addEventListener("click", doSegment);
  $("addSegment").addEventListener("click", function () {
    state.segments.push(newSegment(""));
    save(); renderSegments();
    var last = $("segments").lastElementChild;
    if (last) last.querySelector(".segtext").focus();
  });
  $("resetPrompt").addEventListener("click", function () {
    state.promptTemplate = G.DEFAULT_PROMPT; $("promptTemplate").value = state.promptTemplate; save(); updatePreview();
  });
  $("runPending").addEventListener("click", runPending);
  $("runAll").addEventListener("click", runAll);
  $("stopRun").addEventListener("click", stopRun);
  $("doMerge").addEventListener("click", doMerge);
  $("copyArticle").addEventListener("click", function () {
    var t = articleText();
    navigator.clipboard.writeText(t).then(function () { $("mergeNote").textContent = "已複製到剪貼簿。"; },
      function () { $("article").select(); document.execCommand("copy"); });
  });
  $("downloadMd").addEventListener("click", function () { download(fileName(".md"), articleText(), "text/markdown"); });
  $("downloadTxt").addEventListener("click", function () { download(fileName(".txt"), G.markdownToText(articleText()), "text/plain"); });
  $("accountSelect").addEventListener("change", function (e) {
    state.account = e.target.value;
    state.notebookSelect = "";
    save(); loadNotebooks();
  });
  $("libraryLoad").addEventListener("click", loadFromLibrary);
  $("libraryRefresh").addEventListener("click", loadLibrary);
  $("loadFile").addEventListener("change", function (e) {
    var f = e.target.files[0];
    if (!f) return;
    var r = new FileReader();
    r.onload = function () {
      state.sourceText = r.result; $("sourceText").value = r.result;
      if (!state.title) { state.title = f.name.replace(/\.[^.]+$/, ""); $("title").value = state.title; }
      save(); updateSourceCount();
    };
    r.readAsText(f, "utf-8");
    e.target.value = "";
  });
  $("exportProject").addEventListener("click", exportProject);
  $("importProject").addEventListener("change", function (e) { if (e.target.files[0]) importProject(e.target.files[0]); e.target.value = ""; });
  $("resetAll").addEventListener("click", function () {
    if (!confirm("清除全部經文、段落、回答與文章？")) return;
    state = freshState(); save(); initFromState();
  });
  window.addEventListener("beforeunload", function () { localStorage.setItem(STORE_KEY, JSON.stringify(state)); });

  loadConfig();
  loadAccounts().then(loadNotebooks);
  loadLibrary();
})();
