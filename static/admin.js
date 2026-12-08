/* GNQT 管理頁：只有輸入管理密碼後才看得到。 */
(function () {
  "use strict";
  function $(id) { return document.getElementById(id); }

  function getJSON(path, post) {
    var opts = { credentials: "same-origin", headers: {} };
    if (post) { opts.method = "POST"; opts.headers["Content-Type"] = "application/json"; opts.body = "{}"; }
    return fetch(path, opts).then(function (r) {
      return r.json().then(function (d) {
        if (!r.ok) throw new Error(d.error || "HTTP " + r.status);
        return d;
      });
    });
  }

  function fmtTime(t) {
    if (!t) return "";
    var d = new Date(t * 1000);
    return d.toLocaleString();
  }

  var STATUS = { queued: "排隊中", running: "查詢中", done: "完成", error: "失敗" };

  function loadStatus() {
    getJSON("/api/admin/status").then(function (s) {
      var lines = [
        "後端：" + (s.backend.backend === "mock" ? "模擬模式" : "nlm（Gemini Notebook）"),
        "主頁和查詢要密碼：" + (s.protect_queries ? "是" : "否（任何連得到的人都能查詢）"),
        "同時查詢上限：" + s.max_concurrent_jobs,
        "額外允許的來源：" + (s.allowed_origins.length ? s.allowed_origins.join(", ") : "（無）"),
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
    getJSON("/api/admin/jobs").then(function (d) {
      var box = $("jobs");
      box.innerHTML = "";
      if (!d.jobs.length) { box.textContent = "目前沒有查詢紀錄（伺服器重新啟動後會清空）。"; return; }
      var table = document.createElement("table");
      table.className = "jobs";
      var head = table.insertRow();
      ["時間", "來源 IP", "筆記本", "字數", "狀態"].forEach(function (h) {
        var th = document.createElement("th"); th.textContent = h; head.appendChild(th);
      });
      d.jobs.forEach(function (j) {
        var tr = table.insertRow();
        [fmtTime(j.created_at), j.client, j.notebook_id, String(j.prompt_chars),
          (STATUS[j.status] || j.status) + (j.error ? "：" + j.error : "")].forEach(function (v) {
          tr.insertCell().textContent = v;
        });
      });
      box.appendChild(table);
    }).catch(function (e) { $("jobs").textContent = "讀取失敗：" + e.message; });
  }

  $("checkLogin").addEventListener("click", function () {
    var btn = $("checkLogin"), out = $("loginResult");
    btn.disabled = true; out.hidden = false; out.textContent = "檢查中…（最多約一分鐘）";
    getJSON("/api/admin/check-login", true).then(function (r) {
      out.textContent = (r.ok ? "✓ 登入有效" : "✗ 登入無效或已過期，請照 README 重新匯入 cookie。") + "\n\n" + (r.output || "");
    }).catch(function (e) { out.textContent = "檢查失敗：" + e.message; })
      .then(function () { btn.disabled = false; });
  });
  $("refreshJobs").addEventListener("click", function () { loadStatus(); loadJobs(); });

  loadStatus();
  loadJobs();
})();
