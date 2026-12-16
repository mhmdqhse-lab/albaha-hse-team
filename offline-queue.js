/* Shared save queue: keeps a form payload on the device when sending fails
   and re-sends it when the connection returns. No visitor-facing
   explanation is rendered; only a small pending count appears while
   items are waiting. */
(function () {
  "use strict";
  var DB_NAME = "hse-offline-queue";
  var STORE = "queue";
  var LS_KEY = "hse_offline_queue_v1";
  var syncing = false;
  var chipEl = null;
  var panelEl = null;

  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "q-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  function isEn() {
    return (document.documentElement.lang || "").toLowerCase().indexOf("en") === 0;
  }

  /* ---------- storage (IndexedDB, localStorage fallback) ---------- */
  function idb() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error("no-idb")); return; }
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function idbTx(mode, fn) {
    return idb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, mode);
        var store = tx.objectStore(STORE);
        var out = fn(store);
        tx.oncomplete = function () { db.close(); resolve(out && out._value); };
        tx.onerror = function () { db.close(); reject(tx.error); };
        tx.onabort = function () { db.close(); reject(tx.error); };
      });
    });
  }
  function lsAll() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || "[]"); } catch (e) { return []; }
  }
  function lsSave(items) { localStorage.setItem(LS_KEY, JSON.stringify(items)); }

  function all() {
    return idbTx("readonly", function (store) {
      var holder = { _value: [] };
      var req = store.getAll();
      req.onsuccess = function () { holder._value = req.result || []; };
      return holder;
    }).catch(function () { return lsAll(); }).then(function (items) {
      return items.sort(function (a, b) { return a.createdAt - b.createdAt; });
    });
  }
  function put(item) {
    return idbTx("readwrite", function (store) { store.put(item); })
      .catch(function () {
        var items = lsAll().filter(function (x) { return x.id !== item.id; });
        items.push(item); lsSave(items);
      });
  }
  function remove(id) {
    return idbTx("readwrite", function (store) { store.delete(id); })
      .catch(function () { lsSave(lsAll().filter(function (x) { return x.id !== id; })); })
      .then(function () {
        /* also clear any fallback copy */
        try { lsSave(lsAll().filter(function (x) { return x.id !== id; })); } catch (e) {}
      });
  }

  /* ---------- photo compression ---------- */
  function compressPhoto(dataUrl) {
    return new Promise(function (resolve) {
      if (typeof dataUrl !== "string" || dataUrl.indexOf("data:image/") !== 0) { resolve(dataUrl); return; }
      var img = new Image();
      img.onload = function () {
        try {
          var max = 1600;
          var w = img.naturalWidth, h = img.naturalHeight;
          if (!w || !h) { resolve(dataUrl); return; }
          var scale = Math.min(1, max / Math.max(w, h));
          var cw = Math.round(w * scale), ch = Math.round(h * scale);
          var canvas = document.createElement("canvas");
          canvas.width = cw; canvas.height = ch;
          var ctx = canvas.getContext("2d");
          ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          var out = canvas.toDataURL("image/jpeg", 0.82);
          resolve(out.length < dataUrl.length ? out : dataUrl);
        } catch (e) { resolve(dataUrl); }
      };
      img.onerror = function () { resolve(dataUrl); };
      img.src = dataUrl;
    });
  }
  function compressPayload(payload) {
    if (!payload || !Array.isArray(payload.photos) || !payload.photos.length) {
      return Promise.resolve(payload);
    }
    return Promise.all(payload.photos.map(compressPhoto)).then(function (photos) {
      var copy = {};
      for (var k in payload) copy[k] = payload[k];
      copy.photos = photos;
      return copy;
    });
  }

  /* ---------- sending ---------- */
  function post(url, payload) {
    return fetch(url, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload)
    });
  }

  function submit(url, payload) {
    var prepared = {};
    for (var k in payload) prepared[k] = payload[k];
    if (!prepared.clientId) prepared.clientId = uid();
    return compressPayload(prepared).then(function (finalPayload) {
      if (navigator.onLine === false) return queue(url, finalPayload);
      return post(url, finalPayload).then(function () {
        return { queued: false };
      }).catch(function () {
        return queue(url, finalPayload);
      });
    });
  }

  function queue(url, payload) {
    var item = {
      id: payload.clientId || uid(),
      url: url,
      payload: payload,
      reportType: payload.reportType || "",
      createdAt: Date.now(),
      attempts: 0
    };
    return put(item).then(function () {
      refreshUi();
      return { queued: true, id: item.id };
    });
  }

  function sync() {
    if (syncing || navigator.onLine === false) return Promise.resolve(0);
    syncing = true;
    var sent = 0;
    function next() {
      return all().then(function (items) {
        if (!items.length) return sent;
        var item = items[0];
        return post(item.url, item.payload).then(function () {
          sent++;
          return remove(item.id).then(next);
        }).catch(function () {
          item.attempts = (item.attempts || 0) + 1;
          return put(item).then(function () { return sent; });
        });
      });
    }
    return next().then(function (n) {
      syncing = false;
      refreshUi();
      if (n > 0) flashSynced();
      return n;
    }).catch(function () {
      syncing = false;
      refreshUi();
      return sent;
    });
  }

  /* ---------- minimal status UI (only while items are waiting) ---------- */
  function ensureUi() {
    if (chipEl) return;
    var style = document.createElement("style");
    style.textContent =
      "#hseQueueChip{position:fixed;bottom:76px;inset-inline-start:16px;z-index:1000;display:none;" +
      "align-items:center;gap:7px;background:#0F2942;color:#fff;border:1px solid #C5A880;" +
      "border-radius:999px;padding:9px 15px;font-family:inherit;font-size:14px;font-weight:700;" +
      "cursor:pointer;box-shadow:0 4px 14px rgba(15,41,66,.35);max-width:calc(100vw - 32px)}" +
      "#hseQueueChip .dot{width:9px;height:9px;border-radius:50%;background:#C5A880;flex:none}" +
      "#hseQueuePanel{position:fixed;bottom:128px;inset-inline-start:16px;z-index:1000;display:none;" +
      "background:#fff;color:#0F2942;border:1px solid #d7e3ea;border-top:3px solid #00859E;" +
      "border-radius:14px;padding:12px 14px;width:min(320px,calc(100vw - 32px));" +
      "box-shadow:0 10px 30px rgba(15,41,66,.28);font-family:inherit}" +
      "html[data-theme='dark'] #hseQueuePanel{background:#10283f;color:#e8f1f6;border-color:#24465f}" +
      "#hseQueuePanel .row{display:flex;align-items:center;gap:8px;padding:7px 0;" +
      "border-bottom:1px solid rgba(0,133,158,.18);font-size:14px}" +
      "#hseQueuePanel .row:last-of-type{border-bottom:none}" +
      "#hseQueuePanel .meta{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      "#hseQueuePanel .del{background:none;border:none;color:#8a5a12;font-size:17px;cursor:pointer;" +
      "padding:2px 7px;line-height:1}" +
      "#hseQueuePanel .send{margin-top:10px;width:100%;background:#00859E;color:#fff;border:none;" +
      "border-radius:10px;padding:10px;font-family:inherit;font-size:15px;font-weight:700;cursor:pointer}" +
      "@media print{#hseQueueChip,#hseQueuePanel{display:none !important}}";
    document.head.appendChild(style);

    chipEl = document.createElement("button");
    chipEl.id = "hseQueueChip";
    chipEl.type = "button";
    chipEl.className = "no-print";
    chipEl.innerHTML = '<span class="dot"></span><span class="lbl"></span>';
    chipEl.addEventListener("click", function () {
      panelEl.style.display = panelEl.style.display === "block" ? "none" : "block";
      if (panelEl.style.display === "block") renderPanel();
    });
    document.body.appendChild(chipEl);

    panelEl = document.createElement("div");
    panelEl.id = "hseQueuePanel";
    panelEl.className = "no-print";
    document.body.appendChild(panelEl);
  }

  function label(count) {
    return isEn() ? ("Pending (" + count + ")") : ("بانتظار الإرسال (" + count + ")");
  }

  function refreshUi() {
    if (!document.body) return;
    ensureUi();
    return all().then(function (items) {
      if (!items.length) {
        chipEl.style.display = "none";
        panelEl.style.display = "none";
      } else {
        chipEl.querySelector(".lbl").textContent = label(items.length);
        chipEl.style.display = "flex";
        if (panelEl.style.display === "block") renderPanel(items);
      }
      return items.length;
    }).catch(function () { return 0; });
  }

  function renderPanel(items) {
    var render = function (list) {
      panelEl.innerHTML = "";
      list.forEach(function (item) {
        var row = document.createElement("div");
        row.className = "row";
        var meta = document.createElement("span");
        meta.className = "meta";
        var d = new Date(item.createdAt);
        meta.textContent = (item.reportType || "—") + " • " +
          d.toLocaleDateString("en-GB") + " " +
          d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
        var del = document.createElement("button");
        del.type = "button";
        del.className = "del";
        del.textContent = "×";
        del.setAttribute("aria-label", isEn() ? "Delete" : "حذف");
        del.addEventListener("click", function () {
          remove(item.id).then(refreshUi);
        });
        row.appendChild(meta);
        row.appendChild(del);
        panelEl.appendChild(row);
      });
      var send = document.createElement("button");
      send.type = "button";
      send.className = "send";
      send.textContent = isEn() ? "Send now" : "إرسال الآن";
      send.addEventListener("click", function () { sync(); });
      panelEl.appendChild(send);
    };
    if (items) render(items);
    else all().then(render);
  }

  function flashSynced() {
    ensureUi();
    chipEl.querySelector(".lbl").textContent = isEn() ? "Sent ✓" : "تم الإرسال ✓";
    chipEl.style.display = "flex";
    setTimeout(function () { refreshUi(); }, 2600);
  }

  function init() {
    ensureUi();
    refreshUi();
    window.addEventListener("online", function () { sync(); });
    if (navigator.onLine !== false) setTimeout(function () { sync(); }, 900);
  }

  window.HSEOfflineQueue = {
    submit: submit,
    sync: sync,
    pending: function () { return all().then(function (i) { return i.length; }); },
    _all: all,
    _remove: remove,
    _compressPhoto: compressPhoto
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
