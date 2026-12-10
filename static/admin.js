/* GNQT 管理頁：只有輸入管理密碼後才看得到。包含經文庫的上傳、編輯、刪除、排序。 */
(function () {
  "use strict";
  function $(id) { return document.getElementById(id); }
  var ACCEPT = /\.(txt|md|markdown|text)$/i;

  function request(path, body, raw) {
    var opts = { credentials: "same-origin", headers: {} };
    if (raw !== undefined) {
      opts.method = "POST";
      opts.headers["Content-Type"] = "application/octet-stream";
      opts.body = raw;
    } else if (body !== undefined) {
      opts.method = "POST";
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    return fetch(path, opts).then(function (r) {
      return r.json().catch(function () { return { error: "HTTP " + r.status }; }).then(function (d) {
        if (!r.ok || d.error) throw new Error(d.error || "HTTP " + r.status);
        return d;
      });
    });
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function btn(label, onClick, cls) {
    var b = el("button", cls || "", label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }

  // ------------------------------------------------------------ 經文庫
  var items = [];
  var types = ["經", "論", "律", "疏", "其他"];
  var editing = null; // 正在編輯的 id；"" 代表新增

  function folderLabel(f) { return f || "（最上層）"; }

  // 依清單順序把經文分組，每組是一個資料夾
  function groups() {
    var out = [], idx = {};
    items.forEach(function (it) {
      if (!(it.folder in idx)) { idx[it.folder] = out.length; out.push({ folder: it.folder, items: [] }); }
      out[idx[it.folder]].items.push(it);
    });
    return out;
  }

  function loadLibrary() {
    return request("/api/library").then(function (d) {
      items = d.items;
      types = d.types || types;
      renderLibrary();
    }).catch(function (e) { $("libCount").textContent = "讀取經文庫失敗：" + e.message; });
  }

  function renderLibrary() {
    var gs = groups();
    $("libCount").textContent = items.length ? "共 " + items.length + " 篇，" + gs.length + " 個資料夾" : "經文庫是空的，先上傳經文吧。";
    var dl = $("folderList");
    dl.innerHTML = "";
    gs.forEach(function (g) { if (g.folder) { var o = el("option"); o.value = g.folder; dl.appendChild(o); } });
    var sel = $("edType");
    if (!sel.options.length) types.forEach(function (t) { var o = el("option", "", t); o.value = t; sel.appendChild(o); });

    var tree = $("libTree");
    tree.innerHTML = "";
    gs.forEach(function (g, gi) {
      var box = el("div", "folder");
      var head = el("div", "folderhead");
      head.appendChild(el("strong", "", "📁 " + folderLabel(g.folder) + "（" + g.items.length + " 篇）"));
      head.appendChild(btn("↑", function () { moveFolder(gi, -1); })).disabled = gi === 0;
      head.appendChild(btn("↓", function () { moveFolder(gi, 1); })).disabled = gi === gs.length - 1;
      if (g.folder) {
        head.appendChild(btn("改名", function () { renameFolder(g.folder); }));
        head.appendChild(btn("刪除資料夾", function () { deleteFolder(g.folder, g.items.length); }, "danger"));
      }
      box.appendChild(head);
      g.items.forEach(function (it, ii) {
        var row = el("div", "item");
        row.dataset.id = it.id;
        row.appendChild(el("span", "name", it.title));
        row.appendChild(el("span", "badge", it.type));
        row.appendChild(el("span", "muted small", it.chars + " 字"));
        row.appendChild(btn("↑", function () { moveItem(it.id, -1); })).disabled = ii === 0;
        row.appendChild(btn("↓", function () { moveItem(it.id, 1); })).disabled = ii === g.items.length - 1;
        row.appendChild(btn("編輯", function () { openEditor(it.id); }));
        row.appendChild(btn("刪除", function () { deleteItem(it); }, "danger"));
        box.appendChild(row);
      });
      tree.appendChild(box);
    });
  }

  function saveOrder(ids) {
    return request("/api/admin/library/order", { ids: ids }).then(loadLibrary)
      .catch(function (e) { alert("排序失敗：" + e.message); loadLibrary(); });
  }

  function moveItem(id, dir) {
    // 只在同一個資料夾裡移動
    var gs = groups();
    var ids = [];
    gs.forEach(function (g) {
      var list = g.items.map(function (it) { return it.id; });
      var i = list.indexOf(id);
      if (i >= 0 && i + dir >= 0 && i + dir < list.length) {
        list.splice(i, 1);
        list.splice(i + dir, 0, id);
      }
      ids = ids.concat(list);
    });
    saveOrder(ids);
  }

  function moveFolder(gi, dir) {
    var gs = groups();
    var j = gi + dir;
    if (j < 0 || j >= gs.length) return;
    var tmp = gs[gi]; gs[gi] = gs[j]; gs[j] = tmp;
    var ids = [];
    gs.forEach(function (g) { g.items.forEach(function (it) { ids.push(it.id); }); });
    saveOrder(ids);
  }

  function renameFolder(folder) {
    var to = prompt("把資料夾「" + folder + "」改名為（可用 / 分層，留空表示移到最上層）：", folder);
    if (to === null || to.trim() === folder) return;
    request("/api/admin/library/rename-folder", { from: folder, to: to.trim() }).then(loadLibrary)
      .catch(function (e) { alert("改名失敗：" + e.message); });
  }

  function deleteFolder(folder, n) {
    if (!confirm("刪除資料夾「" + folder + "」和裡面全部 " + n + " 篇經文（含子資料夾）？刪除後無法復原。")) return;
    request("/api/admin/library/delete-folder", { folder: folder }).then(loadLibrary)
      .catch(function (e) { alert("刪除失敗：" + e.message); });
  }

  function deleteItem(it) {
    if (!confirm("刪除「" + it.title + "」？刪除後無法復原。")) return;
    request("/api/admin/library/delete", { id: it.id }).then(function () {
      if (editing === it.id) closeEditor();
      loadLibrary();
    }).catch(function (e) { alert("刪除失敗：" + e.message); });
  }

  function openEditor(id) {
    var ed = $("editor");
    $("edNote").textContent = "";
    if (!id) {
      editing = "";
      $("editorHeading").textContent = "直接貼上新增";
      $("edTitle").value = ""; $("edFolder").value = $("uploadFolder").value.trim();
      $("edType").value = "經"; $("edText").value = "";
      ed.hidden = false; $("edTitle").focus();
      return;
    }
    request("/api/library/" + encodeURIComponent(id)).then(function (it) {
      editing = it.id;
      $("editorHeading").textContent = "編輯：" + it.title;
      $("edTitle").value = it.title; $("edFolder").value = it.folder;
      $("edType").value = it.type; $("edText").value = it.text;
      ed.hidden = false;
      ed.scrollIntoView({ behavior: "smooth", block: "start" });
    }).catch(function (e) { alert("讀取失敗：" + e.message); });
  }

  function closeEditor() { editing = null; $("editor").hidden = true; }

  function saveEditor() {
    var body = { title: $("edTitle").value, folder: $("edFolder").value, type: $("edType").value, text: $("edText").value };
    var p = editing ? request("/api/admin/library/update", Object.assign({ id: editing }, body))
      : request("/api/admin/library/create", body);
    $("edSave").disabled = true;
    p.then(function () { closeEditor(); return loadLibrary(); })
      .catch(function (e) { $("edNote").textContent = "儲存失敗：" + e.message; })
      .then(function () { $("edSave").disabled = false; });
  }

  // ------------------------------------------------------------ 上傳
  function logLine(text, bad) {
    var box = $("uploadLog");
    box.hidden = false;
    var line = el("div", bad ? "bad" : "", text);
    box.appendChild(line);
    box.scrollTop = box.scrollHeight;
  }

  function readBuffer(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error || new Error("讀取失敗")); };
      r.readAsArrayBuffer(file);
    });
  }

  var STATUS = { added: "已新增", replaced: "已取代", skipped: "同名已存在，略過" };

  // entries：[{ file, path }]，path 是含資料夾的相對路徑
  function uploadAll(entries) {
    var skippedType = entries.filter(function (e) { return !ACCEPT.test(e.path); });
    entries = entries.filter(function (e) { return ACCEPT.test(e.path); });
    entries.sort(function (a, b) { return a.path.localeCompare(b.path, "zh-Hant", { numeric: true }); });
    $("uploadLog").innerHTML = "";
    if (skippedType.length) logLine("略過 " + skippedType.length + " 個不是 .txt/.md 的檔案。", true);
    if (!entries.length) { logLine("沒有可以上傳的純文字檔。", true); return Promise.resolve(); }
    logLine("開始上傳 " + entries.length + " 個檔案…");
    var folder = $("uploadFolder").value.trim();
    var conflict = $("onConflict").value;
    var counts = { added: 0, replaced: 0, skipped: 0, failed: 0 };
    var chain = Promise.resolve();
    entries.forEach(function (e) {
      chain = chain.then(function () {
        return readBuffer(e.file).then(function (buf) {
          var q = "?path=" + encodeURIComponent(e.path) + "&folder=" + encodeURIComponent(folder) +
            "&on_conflict=" + encodeURIComponent(conflict);
          return request("/api/admin/library/upload" + q, undefined, buf);
        }).then(function (res) {
          counts[res.status] = (counts[res.status] || 0) + 1;
          var enc = res.item.encoding && res.item.encoding !== "utf-8" ? "（由 " + res.item.encoding + " 轉成 UTF-8）" : "";
          logLine(e.path + "：" + (STATUS[res.status] || res.status) + enc);
        }).catch(function (err) {
          counts.failed += 1;
          logLine(e.path + "：失敗，" + err.message, true);
        });
      });
    });
    return chain.then(function () {
      logLine("完成：新增 " + counts.added + "，取代 " + counts.replaced + "，略過 " + counts.skipped + "，失敗 " + counts.failed + "。");
      return loadLibrary();
    });
  }

  function fromFileList(list) {
    return Array.prototype.map.call(list, function (f) {
      return { file: f, path: f.webkitRelativePath || f.name };
    });
  }

  // 拖放：資料夾要用 webkitGetAsEntry 一層層讀
  function walkEntry(entry, prefix) {
    if (entry.isFile) {
      return new Promise(function (resolve) {
        entry.file(function (f) { resolve([{ file: f, path: prefix + f.name }]); }, function () { resolve([]); });
      });
    }
    if (entry.isDirectory) {
      var reader = entry.createReader();
      var all = [];
      return new Promise(function (resolve) {
        (function readMore() {
          reader.readEntries(function (batch) {
            if (!batch.length) {
              Promise.all(all.map(function (c) { return walkEntry(c, prefix + entry.name + "/"); }))
                .then(function (lists) { resolve([].concat.apply([], lists)); });
              return;
            }
            all = all.concat(Array.prototype.slice.call(batch));
            readMore();
          }, function () { resolve([]); });
        })();
      });
    }
    return Promise.resolve([]);
  }

  function onDrop(ev) {
    ev.preventDefault();
    $("dropZone").classList.remove("over");
    var dt = ev.dataTransfer;
    var entries = [];
    if (dt.items && dt.items.length && dt.items[0].webkitGetAsEntry) {
      for (var i = 0; i < dt.items.length; i++) {
        var en = dt.items[i].webkitGetAsEntry();
        if (en) entries.push(en);
      }
      Promise.all(entries.map(function (en) { return walkEntry(en, ""); }))
        .then(function (lists) { uploadAll([].concat.apply([], lists)); });
    } else {
      uploadAll(fromFileList(dt.files));
    }
  }

  // ------------------------------------------------------------ Google 帳號
  function showResult(text) {
    var out = $("loginResult");
    out.hidden = false;
    out.textContent = text;
  }

  function loadAccounts() {
    return request("/api/admin/accounts").then(function (d) {
      var box = $("accountList");
      box.innerHTML = "";
      if (!d.accounts.length) {
        box.textContent = d.backend === "mock" ? "（模擬模式）還沒有帳號。" : "還沒有帳號。請照下面的步驟登入第一個帳號。";
        return;
      }
      var table = el("table", "jobs");
      var head = table.insertRow();
      ["帳號", "顯示名稱", "Google 帳號", "", ""].forEach(function (h) { head.appendChild(el("th", "", h)); });
      d.accounts.forEach(function (a) {
        var tr = table.insertRow();
        tr.insertCell().textContent = a.name;
        tr.insertCell().textContent = a.label || "—";
        tr.insertCell().textContent = a.email || "（未知）";
        var c = tr.insertCell();
        if (a.active) c.appendChild(el("span", "badge ok", "預設"));
        else c.appendChild(btn("設為預設", function () { post("activate", { name: a.name }); }));
        var acts = tr.insertCell();
        acts.className = "actions";
        acts.appendChild(btn("檢查登入", function (ev) { checkLogin(a.name, ev.target); }));
        acts.appendChild(btn("改顯示名稱", function () {
          var v = prompt("「" + a.name + "」的顯示名稱（主頁上看到的名字）：", a.label || "");
          if (v !== null) post("label", { name: a.name, label: v });
        }));
        acts.appendChild(btn("刪除", function () {
          if (confirm("刪除帳號「" + a.name + "」的登入資料？之後要用得重新登入。")) post("remove", { name: a.name });
        }, "danger"));
      });
      box.appendChild(table);
    }).catch(function (e) { $("accountList").textContent = "讀取帳號失敗：" + e.message; });
  }

  function post(action, body) {
    return request("/api/admin/accounts/" + action, body).then(function (r) {
      if (r.output) showResult(r.output);
      loadAccounts(); loadStatus();
    }).catch(function (e) { alert(e.message); });
  }

  function checkLogin(name, button) {
    button.disabled = true;
    showResult("正在檢查「" + name + "」的登入…（最多約一分鐘）");
    request("/api/admin/check-login", { account: name }).then(function (r) {
      showResult((r.ok ? "✓ 「" + name + "」登入有效" : "✗ 「" + name + "」登入無效或已過期，請照下面的步驟重新登入（帳號名稱填一樣的）。") +
        "\n\n" + (r.output || ""));
    }).catch(function (e) { showResult("檢查失敗：" + e.message); })
      .then(function () { button.disabled = false; });
  }

  function addAccount() {
    var name = $("accName").value.trim();
    var cookies = $("accCookies").value;
    if (!name) { $("accNote").textContent = "請填帳號名稱。"; return; }
    if (!cookies.trim()) { $("accNote").textContent = "請貼上從瀏覽器複製的內容。"; return; }
    $("accAdd").disabled = true;
    $("accNote").textContent = "登入中，伺服器正在向 Google 確認…";
    fetch("/api/admin/accounts/add", {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name, label: $("accLabel").value, cookies: cookies }),
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d.error) {
        $("accNote").textContent = d.error + " 請確認複製的是 notebooklm.google.com 那一筆，而且瀏覽器裡已登入。";
        if (d.output) showResult(d.output);
        return;
      }
      $("accCookies").value = ""; $("accName").value = ""; $("accLabel").value = "";
      $("accNote").textContent = "✓ 已登入「" + name + "」。";
      if (d.output) showResult(d.output);
      loadAccounts(); loadStatus();
    }).catch(function (e) { $("accNote").textContent = "登入失敗：" + e.message; })
      .then(function () { $("accAdd").disabled = false; });
  }

  // ------------------------------------------------------------ 伺服器狀態
  function fmtTime(t) { return t ? new Date(t * 1000).toLocaleString() : ""; }
  var JOB_STATUS = { queued: "排隊中", running: "查詢中", done: "完成", error: "失敗" };

  function loadStatus() {
    request("/api/admin/status").then(function (s) {
      var lines = [
        "後端：" + (s.backend.backend === "mock" ? "模擬模式" : "nlm（Gemini Notebook）"),
        "預設 Google 帳號：" + (s.active_account || "（尚未登入）"),
        "主頁和查詢要密碼：" + (s.protect_queries ? "是" : "否（任何連得到的人都能查詢）"),
        "同時查詢上限：" + s.max_concurrent_jobs,
        "額外允許的來源：" + (s.allowed_origins.length ? s.allowed_origins.join(", ") : "（無）"),
        "經文庫位置：" + s.library_dir + "（" + s.library_count + " 篇）" + (s.library_error ? "\n  錯誤：" + s.library_error : ""),
        "查詢數：排隊 " + s.jobs.queued + "，進行中 " + s.jobs.running + "，完成 " + s.jobs.done + "，失敗 " + s.jobs.error,
        "",
        "這次連線伺服器看到的標頭：",
        "  Host：" + (s.request_headers.host || ""),
        "  CF-Connecting-IP：" + (s.request_headers.cf_connecting_ip || "（無，代表不是經過 Cloudflare）"),
        "  X-Forwarded-Proto：" + (s.request_headers.x_forwarded_proto || ""),
      ];
      $("status").textContent = lines.join("\n");
    }).catch(function (e) { $("status").textContent = "讀取失敗：" + e.message; });
  }

  function loadJobs() {
    request("/api/admin/jobs").then(function (d) {
      var box = $("jobs");
      box.innerHTML = "";
      if (!d.jobs.length) { box.textContent = "目前沒有查詢紀錄（伺服器重新啟動後會清空）。"; return; }
      var table = el("table", "jobs");
      var head = table.insertRow();
      ["時間", "來源 IP", "帳號", "筆記本", "字數", "狀態"].forEach(function (h) { head.appendChild(el("th", "", h)); });
      d.jobs.forEach(function (j) {
        var tr = table.insertRow();
        [fmtTime(j.created_at), j.client, j.account || "—", j.notebook_id, String(j.prompt_chars),
          (JOB_STATUS[j.status] || j.status) + (j.error ? "：" + j.error : "")].forEach(function (v) {
          tr.insertCell().textContent = v;
        });
      });
      box.appendChild(table);
    }).catch(function (e) { $("jobs").textContent = "讀取失敗：" + e.message; });
  }

  // ------------------------------------------------------------ 事件
  $("uploadFiles").addEventListener("change", function (e) { uploadAll(fromFileList(e.target.files)); e.target.value = ""; });
  $("uploadDir").addEventListener("change", function (e) { uploadAll(fromFileList(e.target.files)); e.target.value = ""; });
  var dz = $("dropZone");
  dz.addEventListener("dragover", function (e) { e.preventDefault(); dz.classList.add("over"); });
  dz.addEventListener("dragleave", function () { dz.classList.remove("over"); });
  dz.addEventListener("drop", onDrop);
  $("newText").addEventListener("click", function () { openEditor(""); });
  $("edSave").addEventListener("click", saveEditor);
  $("edCancel").addEventListener("click", closeEditor);
  $("refreshLib").addEventListener("click", loadLibrary);
  $("accAdd").addEventListener("click", addAccount);
  $("refreshJobs").addEventListener("click", function () { loadStatus(); loadJobs(); });

  window.GNQTAdmin = { uploadAll: uploadAll, loadLibrary: loadLibrary, items: function () { return items; } };
  loadLibrary();
  loadAccounts();
  loadStatus();
  loadJobs();
})();
