/* GNQT 網頁介面 */
(function () {
  "use strict";
  var G = window.GNQT;
  var STORE_KEY = "gnqt.state.v1";
  var PROJECT_KEY = "gnqt.project.v1";
  var $ = function (id) { return document.getElementById(id); };

  // ------------------------------------------------------------ 狀態
  var state = load() || freshState();
  var running = false;
  var stopRequested = false;
  var controllers = [];
  // 伺服器上的專案：id、版本號（rev 給整份專案，segRev 給段落）、還沒存上去的修改
  var proj = loadMeta();
  var serverOK = false;   // 專案能不能存到伺服器（NAS）
  var serverRun = null;   // 背景查詢的狀態
  var pollTimer = null;
  var cfg = {};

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

  function newSegment(text, heading) {
    var seg = { id: uid(), text: text || "", answer: "", status: "idle", error: "", answeredText: "", conversationId: "" };
    if (heading && heading.length) seg.heading = heading;
    return seg;
  }

  function loadMeta() {
    try {
      var m = JSON.parse(localStorage.getItem(PROJECT_KEY) || "null");
      if (m && typeof m.id === "string") return { id: m.id, rev: m.rev || 0, segRev: m.segRev || 0, dirty: !!m.dirty };
    } catch (e) { /* ignore */ }
    return { id: "", rev: 0, segRev: 0, dirty: false };
  }

  function storeMeta() {
    try { localStorage.setItem(PROJECT_KEY, JSON.stringify(proj)); } catch (e) { /* ignore */ }
  }

  function hasContent(s) {
    return !!(s && ((s.sourceText || "").trim() || (s.segments || []).length || (s.article || "").trim()));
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
  var editSeq = 0;
  function saveLocal() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* 空間不足時略過 */ }
    storeMeta();
  }
  function save() {
    editSeq += 1;
    proj.dirty = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveLocal, 200);
    scheduleServerSave();
  }

  // ------------------------------------------------------------ 存到伺服器（NAS）
  var serverTimer = null;
  var saving = null;
  var saveAgain = false;
  function scheduleServerSave() {
    if (!serverOK) return;
    clearTimeout(serverTimer);
    serverTimer = setTimeout(flushServer, window.GNQT_SAVE_MS || 800);
  }

  function projectNote(msg, kind) {
    var el = $("projectNote");
    el.textContent = msg || "";
    el.className = "small " + (kind === "bad" ? "error" : "muted");
    el.hidden = !msg;
  }

  /** 把目前的內容存到伺服器；回傳的 Promise 會等到所有排隊中的儲存都完成。 */
  function flushServer() {
    clearTimeout(serverTimer);
    if (!serverOK) return Promise.resolve();
    if (saving) { saveAgain = true; return saving; }
    var seq = editSeq;
    var req;
    if (!proj.id) {
      if (!hasContent(state)) return Promise.resolve();
      req = api("/api/projects", { state: state }).then(function (p) {
        proj = { id: p.id, rev: p.rev, segRev: p.seg_rev, dirty: false };
        refreshProjectList();
      });
    } else {
      req = api("/api/projects/" + encodeURIComponent(proj.id), {
        state: state, base_rev: proj.rev, seg_rev: proj.segRev,
      }).then(function (res) {
        proj.rev = res.rev;
        proj.segRev = res.seg_rev;
        if (res.segments) mergeServerSegments(res.segments);
        if (seq === editSeq) proj.dirty = false;
        applyRun(res.run);
      }).catch(function (e) {
        if (e.status === 409 && e.data && e.data.project) {
          adoptProject(e.data.project);
          projectNote("這個專案剛在別的裝置改過，已換成最新的內容。");
        } else if (e.status === 404) {
          proj = { id: "", rev: 0, segRev: 0, dirty: true };
          projectNote("伺服器上找不到這個專案（可能被刪了），會另存成新專案。");
          saveAgain = true;
        } else throw e;
      });
    }
    saving = req.then(function () {
      if (!/剛在別的裝置|另存成新專案/.test($("projectNote").textContent)) projectNote("");
      saveLocal();
    }, function (e) {
      projectNote("存到伺服器失敗：" + e.message + "。內容還在這個瀏覽器裡，稍後會再試。", "bad");
    }).then(function () {
      saving = null;
      if (saveAgain) { saveAgain = false; return flushServer(); }
    });
    return saving;
  }

  /** 用伺服器上的段落更新畫面；同一批段落就只更新內容，不重畫（保留游標）。 */
  function mergeServerSegments(segs) {
    var same = segs.length === state.segments.length && segs.every(function (s, i) { return s.id === state.segments[i].id; });
    if (same) {
      segs.forEach(function (s, i) { Object.assign(state.segments[i], s); updateCard(state.segments[i]); });
      updateCounts();
    } else {
      state.segments = segs;
      renderSegments();
    }
    updatePreview();
  }

  function adoptProject(p) {
    state = Object.assign(freshState(), p.state || {});
    proj = { id: p.id, rev: p.rev, segRev: p.seg_rev, dirty: false };
    serverRun = null;
    saveLocal();
    initFromState();
    applyRun(p.run, true);
    if (booted) loadAccounts().then(loadNotebooks);
  }
  var booted = false;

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
            err.status = r.status;
            err.data = data;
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
    api("/api/config").then(function (c) {
      cfg = c;
      ["t", "s"].forEach(function (v) {
        var o = $("exportVariant").querySelector('option[value="' + v + '"]');
        o.disabled = !cfg.convert;
        if (!cfg.convert && o.textContent.indexOf("（") < 0) o.textContent += "（伺服器沒裝轉換元件）";
      });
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

  function loadFromLibrary(pickedId) {
    var id = typeof pickedId === "string" ? pickedId : $("libraryPick").value;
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

  function doSearch() {
    var q = $("librarySearch").value.trim();
    var box = $("searchResults");
    box.innerHTML = "";
    if (!q) { box.hidden = true; return; }
    box.hidden = false;
    var wait = document.createElement("p");
    wait.className = "muted small";
    wait.textContent = "搜尋中…";
    box.appendChild(wait);
    api("/api/library/search?q=" + encodeURIComponent(q)).then(function (data) {
      box.innerHTML = "";
      var head = document.createElement("p");
      head.className = "muted small";
      head.textContent = data.results.length
        ? "「" + q + "」出現在 " + data.total_items + " 篇，共 " + data.total_hits + " 處" +
          (data.terms && data.terms.length > 1 ? "（繁簡都找了）" : "") + "。"
        : "經文庫裡找不到「" + q + "」。";
      box.appendChild(head);
      var ul = document.createElement("ul");
      ul.className = "searchlist";
      data.results.forEach(function (r) {
        var li = document.createElement("li");
        var top = document.createElement("div");
        top.className = "srhead";
        var t = document.createElement("strong");
        t.textContent = r.title;
        var meta = document.createElement("span");
        meta.className = "muted small";
        meta.textContent = folderLabel(r.folder) + "・" + (r.count ? r.count + " 處" : "標題符合");
        var sp = document.createElement("div");
        sp.className = "spacer";
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "small-btn";
        btn.textContent = "載入";
        btn.addEventListener("click", function () { loadFromLibrary(r.id); });
        top.appendChild(t); top.appendChild(meta); top.appendChild(sp); top.appendChild(btn);
        li.appendChild(top);
        (r.snippets || []).forEach(function (sn) {
          var p = document.createElement("p");
          p.className = "snippet";
          p.appendChild(document.createTextNode((sn.before ? "…" : "") + sn.before));
          var m = document.createElement("mark");
          m.textContent = sn.match;
          p.appendChild(m);
          p.appendChild(document.createTextNode(sn.after + (sn.after ? "…" : "")));
          li.appendChild(p);
        });
        ul.appendChild(li);
      });
      box.appendChild(ul);
    }).catch(function (e) {
      box.innerHTML = "";
      var p = document.createElement("p");
      p.className = "error";
      p.textContent = "搜尋失敗：" + e.message;
      box.appendChild(p);
    });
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
    var segs, note = "";
    if (state.segMode === "structure") {
      var st = G.segmentStructured(state.sourceText, { maxChars: Number(state.maxChars) });
      segs = st.segments.map(function (x) { return newSegment(x.text, x.heading); });
      note = st.headings
        ? "找到 " + st.headings + " 個卷、品、科判標題；合併時會變成章節。"
        : "沒找到卷、品、科判的標題，已改成按段落切。";
    } else {
      segs = G.segment(state.sourceText, {
        mode: state.segMode, maxChars: Number(state.maxChars), delimiter: state.delimiter,
      }).map(function (t) { return newSegment(t); });
    }
    if (!segs.length) { alertMsg("請先貼上經文。"); return; }
    var hasAnswers = state.segments.some(function (s) { return s.answer; });
    if (hasAnswers && !confirm("重新分段會清掉目前各段的回答，確定嗎？")) return;
    $("segNote").textContent = note;
    $("segNote").hidden = !note;
    state.segments = segs;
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
      heading: G.headingLabel(segs[i].heading),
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
    var hd = li.querySelector(".segheading");
    hd.textContent = G.headingLabel(seg.heading);
    hd.hidden = !hd.textContent;
    li.querySelector(".segtext").readOnly = running;
    li.querySelector(".answer").readOnly = running;
    var segEl = li.querySelector(".segtext");
    if (document.activeElement !== segEl && segEl.value !== seg.text) segEl.value = seg.text;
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
    $("stopRun").disabled = !on || (serverRun && serverRun.status === "stopping");
    $("doSegment").disabled = on;
    $("addSegment").disabled = on;
    $("progress").hidden = !on && !$("progress").value;
    state.segments.forEach(function (s) { updateCard(s); });
  }

  function runQueue(ids) {
    if (serverOK) return runServer(ids);
    return runLocal(ids);
  }

  // 背景查詢：在伺服器上跑，關掉網頁也會繼續；網頁只是定時看進度
  function runServer(ids) {
    if (running) return;
    if (!notebookId()) { alertMsg("請先選擇筆記本，或輸入筆記本 ID。"); $("notebookSelect").focus(); return; }
    if (!ids.length) { alertMsg("沒有需要送出的段落。"); return; }
    setRunning(true);
    $("progressText").textContent = "送到伺服器…";
    flushServer().then(function () {
      if (!proj.id) throw new Error("專案還沒存到伺服器");
      return api("/api/projects/" + encodeURIComponent(proj.id) + "/run", { ids: ids });
    }).then(function (res) {
      applyRun(res.run);
      pollRun();
    }).catch(function (e) {
      setRunning(false);
      $("progressText").textContent = "";
      alertMsg("無法開始查詢：" + e.message);
    });
  }

  function isActive(run) { return !!run && (run.status === "running" || run.status === "stopping"); }

  function applyRun(run, fromLoad) {
    if (!run || !run.status) { if (fromLoad) { $("progress").hidden = true; $("progressText").textContent = ""; } return; }
    var wasActive = isActive(serverRun);
    serverRun = run;
    var active = isActive(run);
    // 只顯示這次看著跑的查詢，或伺服器重開而中斷的查詢；以前跑完的不再提
    if (!active && !wasActive && !(fromLoad && run.status === "interrupted")) return;
    var prog = $("progress");
    prog.max = run.total || 1; prog.value = run.done || 0; prog.hidden = false;
    var txt = "已完成 " + (run.done || 0) + "／" + (run.total || 0) + " 段" + (run.failed ? "，失敗 " + run.failed + " 段" : "");
    if (run.status === "running") txt += "（在伺服器背景查詢，關掉網頁也會繼續）";
    else if (run.status === "stopping") txt += "（正在停止…）";
    else if (run.status === "stopped") txt += "（已停止）";
    else if (run.status === "done" && !run.failed) txt += "。可以到第 3 步合併成文章。";
    if (run.message) txt += "　" + run.message;
    $("progressText").textContent = txt;
    if (running !== active || active) setRunning(active);
    if (active && !pollTimer) pollTimer = setTimeout(pollRun, window.GNQT_POLL_MS || 1500);
  }

  function pollRun() {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (!proj.id) return;
    var id = proj.id;
    api("/api/projects/" + encodeURIComponent(id)).then(function (p) {
      if (id !== proj.id) return;
      proj.segRev = p.seg_rev;
      mergeServerSegments((p.state || {}).segments || []);
      saveLocal();
      applyRun(p.run);
    }).catch(function () {
      if (!pollTimer) pollTimer = setTimeout(pollRun, (window.GNQT_POLL_MS || 1500) * 2);
    });
  }

  // 伺服器不能存專案時的備用做法：由這個網頁一段一段送（網頁要開著）
  function runLocal(ids) {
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
    if (serverRun && isActive(serverRun) && proj.id) {
      $("stopRun").disabled = true;
      api("/api/projects/" + encodeURIComponent(proj.id) + "/stop", {}).then(function (res) { applyRun(res.run); })
        .catch(function (e) { alertMsg("停止失敗：" + e.message); $("stopRun").disabled = false; });
      return;
    }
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
    downloadBlob(name, new Blob([text], { type: type + ";charset=utf-8" }));
  }

  function downloadBlob(name, blob) {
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

  /** 依「字體」的選擇（原樣／繁體／簡體）回傳文章。 */
  function convertedArticle() {
    var md = articleText();
    var to = $("exportVariant").value;
    if (!to) return Promise.resolve(md);
    return api("/api/convert", { text: md, to: to }).then(function (r) { return r.text; });
  }

  function exportError(e) { $("mergeNote").textContent = "匯出失敗：" + e.message; }

  function downloadDocx() {
    var md = articleText();
    if (!md.trim()) return;
    var to = $("exportVariant").value;
    $("mergeNote").textContent = "正在產生 Word 檔…";
    fetch("/api/export/docx", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: md, title: state.title || "", to: to }),
    }).then(function (r) {
      if (!r.ok) return r.json().catch(function () { return {}; }).then(function (d) { throw new Error(d.error || "HTTP " + r.status); });
      return r.blob();
    }).then(function (blob) {
      downloadBlob(fileName(".docx"), blob);
      $("mergeNote").textContent = "已下載 Word 檔。";
    }).catch(exportError);
  }

  var PRINT_CSS =
    "@page{size:A4;margin:22mm 20mm}" +
    "body{font-family:'Noto Serif CJK TC','Noto Serif CJK SC','Songti TC','PMingLiU','SimSun',serif;" +
    "font-size:12pt;line-height:1.9;color:#111;max-width:46em;margin:2em auto;padding:0 1em}" +
    "h1{font-size:20pt;text-align:center;margin:0 0 1.2em}" +
    "h2{font-size:15pt;margin:1.6em 0 .6em;page-break-after:avoid}" +
    "h3{font-size:13.5pt;margin:1.3em 0 .5em;page-break-after:avoid}" +
    "h4,h5,h6{font-size:12pt;margin:1.1em 0 .4em;page-break-after:avoid}" +
    "p{text-indent:2em;margin:0 0 .7em}" +
    "blockquote{font-family:'Noto Serif CJK TC','Kaiti TC','DFKai-SB','KaiTi',serif;margin:.4em 0 .8em;" +
    "padding:.2em 0 .2em 1em;border-left:3px solid #999;color:#333;page-break-inside:avoid}" +
    "@media print{body{margin:0;max-width:none}}";

  function printPdf() {
    if (!articleText().trim()) return;
    // 先開視窗（要在按鈕的點擊裡開，才不會被擋），內容準備好再寫進去
    var w = window.open("", "_blank");
    if (!w) { alertMsg("瀏覽器擋住了新視窗。請允許這個網站開新視窗後再試。"); return; }
    w.document.write("<p style='font-family:sans-serif'>準備中…</p>");
    convertedArticle().then(function (md) {
      var title = (md.match(/^#\s+(.+)$/m) || [])[1] || state.title || "經文解說";
      w.document.open();
      w.document.write("<!doctype html><html lang='zh-Hant'><head><meta charset='utf-8'><title>" +
        G.escapeHtml(title) + "</title><style>" + PRINT_CSS + "</style></head><body>" +
        G.markdownToHtml(md) + "</body></html>");
      w.document.close();
      w.focus();
      setTimeout(function () { try { w.print(); } catch (e) { /* ignore */ } }, 300);
      $("mergeNote").textContent = "已開啟列印視窗；在列印對話框選「存成 PDF」就能存成 PDF。";
    }).catch(function (e) { w.close(); exportError(e); });
  }

  // ------------------------------------------------------------ 專案匯出入
  function exportProject() {
    download(fileName(".gnqt.json"), JSON.stringify(state, null, 2), "application/json");
  }

  // ------------------------------------------------------------ 專案清單
  function refreshProjectList() {
    if (!serverOK) return Promise.resolve();
    return api("/api/projects").then(function (data) { renderProjectList(data.projects); })
      .catch(function () { /* 清單讀不到不影響編輯 */ });
  }

  function renderProjectList(list) {
    var sel = $("projectPick");
    sel.innerHTML = "";
    if (!proj.id) sel.appendChild(option("", "（新專案，尚未儲存）"));
    list.forEach(function (p) {
      var label = p.title + "（" + p.done + "／" + p.segments + " 段）" + (isActive({ status: p.run_status }) ? "・查詢中" : "");
      sel.appendChild(option(p.id, label));
    });
    sel.value = proj.id;
    $("projectDelete").disabled = !proj.id;
  }

  function openProject(id) {
    clearTimeout(pollTimer); pollTimer = null;
    return api("/api/projects/" + encodeURIComponent(id)).then(function (p) {
      adoptProject(p);
      refreshProjectList();
    });
  }

  function switchProject(id) {
    if (id === proj.id) return;
    flushServer().then(function () { return openProject(id); }).catch(function (e) {
      alertMsg("無法開啟專案：" + e.message);
      $("projectPick").value = proj.id;
    });
  }

  function newProject(seed) {
    return flushServer().then(function () {
      clearTimeout(pollTimer); pollTimer = null;
      var keep = {};
      ["account", "notebookSelect", "notebookId", "promptTemplate", "continueConversation", "concurrency",
        "segMode", "maxChars", "delimiter", "headingStyle", "includeOriginal", "stripCitations"].forEach(function (k) {
        keep[k] = state[k];
      });
      state = Object.assign(freshState(), seed || keep);
      proj = { id: "", rev: 0, segRev: 0, dirty: false };
      serverRun = null;
      setRunning(false);
      $("progress").hidden = true; $("progressText").textContent = "";
      initFromState();
      saveLocal();
      if (!serverOK) return;
      return api("/api/projects", { state: state }).then(function (p) {
        proj = { id: p.id, rev: p.rev, segRev: p.seg_rev, dirty: false };
        saveLocal();
        return refreshProjectList();
      });
    }).catch(function (e) { alertMsg("無法建立專案：" + e.message); });
  }

  function deleteProject() {
    if (!proj.id) return;
    if (running) { alertMsg("這個專案正在查詢，請先停止。"); return; }
    if (!confirm("刪除專案「" + (state.title || "（未命名）") + "」？伺服器上的段落和回答都會刪掉，不能復原。")) return;
    clearTimeout(serverTimer);
    api("/api/projects/" + encodeURIComponent(proj.id) + "/delete", {}).then(function () {
      proj = { id: "", rev: 0, segRev: 0, dirty: false };
      return api("/api/projects");
    }).then(function (data) {
      if (data.projects.length) return openProject(data.projects[0].id);
      return newProject();
    }).catch(function (e) { alertMsg("刪除失敗：" + e.message); });
  }

  function initProjects() {
    return api("/api/projects").then(function (data) {
      serverOK = true;
      var list = data.projects;
      var known = proj.id && list.some(function (p) { return p.id === proj.id; });
      if (known) {
        return api("/api/projects/" + encodeURIComponent(proj.id)).then(function (p) {
          if (proj.dirty && p.rev === proj.rev) {
            // 這個瀏覽器有還沒存上去的修改，而且伺服器沒被別人改過：把修改存上去
            proj.segRev = Math.min(proj.segRev, p.seg_rev);
            renderProjectList(list);
            applyRun(p.run, true);
            return flushServer().then(refreshProjectList);
          }
          adoptProject(p);
          renderProjectList(list);
        });
      }
      if (hasContent(state)) {
        // 以前只存在瀏覽器裡的內容：搬到伺服器上變成一個專案
        proj = { id: "", rev: 0, segRev: 0, dirty: true };
        return flushServer().then(function () {
          if (proj.id) projectNote("已把這個瀏覽器裡的內容存成伺服器上的專案，換台電腦也能接著做。");
        });
      }
      if (list.length) return openProject(list[0].id);
      proj = { id: "", rev: 0, segRev: 0, dirty: false };
      renderProjectList(list);
    }).catch(function (e) {
      serverOK = false;
      $("projectBar").hidden = true;
      projectNote("專案無法存到伺服器（" + e.message + "），目前只存在這個瀏覽器裡，送出查詢時網頁要開著。", "bad");
    });
  }

  function importProject(file) {
    var r = new FileReader();
    r.onload = function () {
      try {
        var s = JSON.parse(r.result);
        if (!s || !Array.isArray(s.segments)) throw new Error("格式不對");
        s = Object.assign(freshState(), s);
        s.segments.forEach(function (seg) { if (!seg.id) seg.id = uid(); if (seg.status === "running") seg.status = "idle"; });
        newProject(s).then(function () { if (serverOK) projectNote("已匯入成新專案。"); });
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
  $("downloadDocx").addEventListener("click", downloadDocx);
  $("printPdf").addEventListener("click", printPdf);
  $("projectPick").addEventListener("change", function (e) { switchProject(e.target.value); });
  $("projectNew").addEventListener("click", function () { newProject(); });
  $("projectDelete").addEventListener("click", deleteProject);
  $("librarySearchBtn").addEventListener("click", doSearch);
  $("librarySearch").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); doSearch(); } });
  $("copyArticle").addEventListener("click", function () {
    var t = articleText();
    navigator.clipboard.writeText(t).then(function () { $("mergeNote").textContent = "已複製到剪貼簿。"; },
      function () { $("article").select(); document.execCommand("copy"); });
  });
  $("downloadMd").addEventListener("click", function () {
    convertedArticle().then(function (t) { download(fileName(".md"), t, "text/markdown"); }, exportError);
  });
  $("downloadTxt").addEventListener("click", function () {
    convertedArticle().then(function (t) { download(fileName(".txt"), G.markdownToText(t), "text/plain"); }, exportError);
  });
  $("accountSelect").addEventListener("change", function (e) {
    state.account = e.target.value;
    state.notebookSelect = "";
    save(); loadNotebooks();
  });
  $("libraryLoad").addEventListener("click", function () { loadFromLibrary(); });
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
  window.addEventListener("beforeunload", function () { saveLocal(); });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden" && proj.dirty) flushServer();
  });

  loadConfig();
  initProjects().then(function () {
    booted = true;
    return loadAccounts();
  }).then(loadNotebooks);
  loadLibrary();
})();
