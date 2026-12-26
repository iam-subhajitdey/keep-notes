/* Keep Clone — Google Keep-style notes, local-first (IndexedDB) with optional
   Google Drive sync. No build step, no dependencies.
   Drive: Google Identity Services + Drive REST, least-privilege drive.file
   scope. Metadata (notes/folders/attachment records) syncs as one JSON
   backup file; image/audio attachments sync as separate Drive files created
   by this app, referenced by Drive file ID in the metadata. */
(function () {
  "use strict";

  var SETTINGS_KEY = "keepClone.settings.v1";
  var COLOURS = ["#f9ab00", "#f28b82", "#fbbc04", "#fff475", "#ccff90", "#a7ffeb", "#cbf0f8", "#aecbfa", "#d7aefb", "#fdcfe8"];
  var DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
  var MAX_IMAGE_INPUT = 25 * 1024 * 1024;   // 25 MB before compression
  var MAX_AUDIO_INPUT = 50 * 1024 * 1024;   // 50 MB
  var MAX_IMAGE_DIM = 1600;

  /* ── Pure helpers (also unit-tested under Node) ─────────────────────── */
  function uid(prefix) {
    return (prefix || "id") + "_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
  }
  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function countWords(text) {
    var m = String(text || "").trim().match(/\S+/g);
    return m ? m.length : 0;
  }
  function normaliseTags(input) {
    var raw = Array.isArray(input) ? input : String(input || "").split(",");
    var seen = {}, out = [];
    raw.forEach(function (t) {
      t = String(t).trim().toLowerCase().replace(/^#/, "");
      if (t && !seen[t]) { seen[t] = 1; out.push(t); }
    });
    return out;
  }
  function makeNote(partial) {
    var now = new Date().toISOString();
    partial = partial || {};
    return {
      id: partial.id || uid("n"),
      title: partial.title || "",
      body: partial.body || "",
      colour: partial.colour || COLOURS[0],
      tags: normaliseTags(partial.tags || []),
      pinned: !!partial.pinned,
      archived: !!partial.archived,
      trashed: !!partial.trashed,
      folderId: partial.folderId || "",
      reminder: partial.reminder || "",
      attachmentIds: Array.isArray(partial.attachmentIds) ? partial.attachmentIds.slice() : [],
      createdAt: partial.createdAt || now,
      updatedAt: partial.updatedAt || now,
    };
  }
  function makeFolder(partial) {
    var now = new Date().toISOString();
    partial = partial || {};
    return {
      id: partial.id || uid("f"),
      name: String(partial.name || "Untitled folder").trim() || "Untitled folder",
      createdAt: partial.createdAt || now,
      updatedAt: partial.updatedAt || now,
    };
  }
  function makeAttachment(partial) {
    var now = new Date().toISOString();
    partial = partial || {};
    return {
      id: partial.id || uid("a"),
      noteId: partial.noteId || "",
      kind: partial.kind === "audio" ? "audio" : "image",
      name: partial.name || (partial.kind === "audio" ? "Audio" : "Image"),
      mime: partial.mime || (partial.kind === "audio" ? "audio/webm" : "image/jpeg"),
      size: Number(partial.size || 0),
      driveFileId: partial.driveFileId || "",
      createdAt: partial.createdAt || now,
      updatedAt: partial.updatedAt || now,
    };
  }
  /* Merge one collection: newer updatedAt wins per id; tombstones win
     unless the item was edited after the deletion. */
  function mergeCollection(localItems, remoteItems, localTombs, remoteTombs, factory) {
    var byId = {};
    (localItems || []).concat(remoteItems || []).forEach(function (item) {
      if (!item || !item.id) return;
      var cur = byId[item.id];
      if (!cur || String(item.updatedAt || "") > String(cur.updatedAt || "")) byId[item.id] = factory(item);
    });
    var tombs = {};
    (localTombs || []).concat(remoteTombs || []).forEach(function (t) {
      if (!t || !t.id) return;
      if (!tombs[t.id] || String(t.deletedAt || "") > String(tombs[t.id].deletedAt || "")) tombs[t.id] = t;
    });
    Object.keys(tombs).forEach(function (id) {
      var item = byId[id];
      if (item && String(item.updatedAt || "") > String(tombs[id].deletedAt || "")) {
        delete tombs[id];
      } else {
        delete byId[id];
      }
    });
    return {
      items: Object.keys(byId).map(function (id) { return byId[id]; }),
      tombstones: Object.keys(tombs).map(function (id) { return tombs[id]; }),
    };
  }
  /* Merge full app data. Attachments whose note no longer exists, and notes
     pointing at deleted folders/attachments, are cleaned up. */
  function mergeData(local, remote) {
    local = local || {}; remote = remote || {};
    var lt = local.tombstones || {}, rt = remote.tombstones || {};
    var notes = mergeCollection(local.notes, remote.notes, lt.notes, rt.notes, makeNote);
    var folders = mergeCollection(local.folders, remote.folders, lt.folders, rt.folders, makeFolder);
    var atts = mergeCollection(local.attachments, remote.attachments, lt.attachments, rt.attachments, makeAttachment);
    var folderIds = {}, attIds = {}, noteIds = {};
    folders.items.forEach(function (f) { folderIds[f.id] = 1; });
    atts.items.forEach(function (a) { attIds[a.id] = 1; });
    notes.items.forEach(function (n) {
      noteIds[n.id] = 1;
      if (n.folderId && !folderIds[n.folderId]) n.folderId = "";
      n.attachmentIds = n.attachmentIds.filter(function (id) { return attIds[id]; });
    });
    atts.items = atts.items.filter(function (a) { return noteIds[a.noteId]; });
    notes.items.sort(function (a, b) { return String(b.updatedAt).localeCompare(String(a.updatedAt)); });
    folders.items.sort(function (a, b) { return a.name.localeCompare(b.name); });
    return {
      notes: notes.items, folders: folders.items, attachments: atts.items,
      tombstones: { notes: notes.tombstones, folders: folders.tombstones, attachments: atts.tombstones },
    };
  }
  function noteMatches(note, query, tag, folderName) {
    if (tag && note.tags.indexOf(tag) === -1) return false;
    if (!query) return true;
    var hay = (note.title + "\n" + note.body + "\n" + note.tags.join(" ") + "\n" + (folderName || "")).toLowerCase();
    return query.toLowerCase().split(/\s+/).every(function (w) { return hay.indexOf(w) !== -1; });
  }
  /* view: all | unfiled | pinned | reminders | archived | trashed | folder:<id> */
  function filterNotes(notes, opts) {
    opts = opts || {};
    var view = opts.view || "all";
    var folderNames = opts.folderNames || {};
    return (notes || []).filter(function (n) {
      if (view === "trashed") { if (!n.trashed) return false; }
      else if (n.trashed) return false;
      else if (view === "archived") { if (!n.archived) return false; }
      else if (n.archived && view !== "reminders") return false;
      if (view === "unfiled" && n.folderId) return false;
      if (view === "pinned" && !n.pinned) return false;
      if (view === "reminders" && !n.reminder) return false;
      if (view.indexOf("folder:") === 0 && n.folderId !== view.slice(7)) return false;
      return noteMatches(n, opts.query || "", opts.tag || "", folderNames[n.folderId]);
    }).sort(function (a, b) {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (view === "reminders") return String(a.reminder).localeCompare(String(b.reminder));
      return String(b.updatedAt).localeCompare(String(a.updatedAt));
    });
  }
  function folderCounts(notes, folders) {
    var counts = {};
    (folders || []).forEach(function (f) { counts[f.id] = 0; });
    (notes || []).forEach(function (n) {
      if (!n.trashed && !n.archived && n.folderId && counts[n.folderId] != null) counts[n.folderId]++;
    });
    return counts;
  }
  function renderMarkdown(text) {
    var lines = String(text || "").split("\n"), html = [], inList = false, checkIndex = -1;
    function inline(s) {
      return escapeHtml(s)
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    }
    lines.forEach(function (line) {
      var check = line.match(/^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/);
      var bullet = line.match(/^\s*[-*]\s+(.*)$/);
      var heading = line.match(/^(#{1,3})\s+(.*)$/);
      if (check) {
        checkIndex++;
        if (inList) { html.push("</ul>"); inList = false; }
        var done = check[1].toLowerCase() === "x";
        html.push('<label class="check' + (done ? " done" : "") + '"><input type="checkbox" data-check-index="' +
          checkIndex + '"' + (done ? " checked" : "") + "><span>" + inline(check[2]) + "</span></label>");
      } else if (bullet) {
        if (!inList) { html.push("<ul>"); inList = true; }
        html.push("<li>" + inline(bullet[1]) + "</li>");
      } else {
        if (inList) { html.push("</ul>"); inList = false; }
        if (heading) html.push("<h" + heading[1].length + ">" + inline(heading[2]) + "</h" + heading[1].length + ">");
        else if (line.trim()) html.push("<p>" + inline(line) + "</p>");
      }
    });
    if (inList) html.push("</ul>");
    return html.join("\n") || '<p class="muted">Nothing to preview yet.</p>';
  }
  function toggleChecklistItem(body, index) {
    var seen = -1;
    return String(body || "").split("\n").map(function (line) {
      if (/^\s*[-*]\s+\[( |x|X)\]\s+/.test(line)) {
        seen++;
        if (seen === index) {
          return line.replace(/\[( |x|X)\]/, function (m, c) { return c.toLowerCase() === "x" ? "[ ]" : "[x]"; });
        }
      }
      return line;
    }).join("\n");
  }
  function attachmentDriveName(att) {
    var ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
      "audio/webm": "webm", "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/wav": "wav" }[att.mime] ||
      (att.kind === "audio" ? "audio" : "img");
    return "keep-clone-attachment-" + att.id + "." + ext;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { makeNote, makeFolder, makeAttachment, mergeData, mergeCollection, filterNotes,
      folderCounts, normaliseTags, countWords, renderMarkdown, toggleChecklistItem, noteMatches,
      escapeHtml, attachmentDriveName };
  }
  if (typeof document === "undefined") return;

  /* ── Browser app ────────────────────────────────────────────────────── */
  var config = window.KEEP_CLONE_CONFIG || {};
  var driveConfigured = !!(config.googleClientId &&
    config.googleClientId !== "YOUR_GOOGLE_OAUTH_WEB_CLIENT_ID" &&
    config.googleClientId.indexOf(".apps.googleusercontent.com") !== -1);
  var driveFileName = config.driveFileName || "Keep Clone backup.json";

  var state = { notes: [], folders: [], attachments: [],
    tombstones: { notes: [], folders: [], attachments: [] } };
  var settings = loadSettings();
  var view = "all", activeTag = "", query = "", editingId = null, previewing = false;
  var accessToken = null, tokenExpiresAt = 0, tokenClient = null, gisLoading = null;
  var driveFileId = null, syncTimer = null, syncing = false, syncQueued = false;
  var blobUrls = {};        // attachmentId -> object URL
  var blobCache = {};       // attachmentId -> Blob (loaded)
  var mediaRecorder = null, recordChunks = [], recordTimer = null, recordStartedAt = 0;

  var $ = function (id) { return document.getElementById(id); };
  var els = {};
  ["notesGrid","emptyState","emptyTitle","emptyText","notesHeading","notesMeta","searchInput",
   "tagCloud","folderList","mobileFolderSelect","countAll","countUnfiled","countPinned",
   "countReminders","countArchived","countTrashed","setupBanner",
   "syncDot","syncStatus","syncHint","driveSignInBtn","driveSyncBtn","driveSignOutBtn",
   "mSyncDot","mSyncStatus","mDriveSignInBtn","mDriveSyncBtn","mDriveSignOutBtn",
   "editor","editorBackdrop","editorTitle","editorBody","editorTags","editorPreview","editorSaved",
   "editorFolder","editorReminder","editorAttachments","wordCount","colourRow","previewToggleBtn",
   "editorPinBtn","editorArchiveBtn","editorDeleteBtn","imageFileInput","audioFileInput",
   "recordBtn","recordStatus","lightbox","lightboxImg","toast","viewToggleBtn","themeToggleBtn"]
   .forEach(function (id) { els[id] = $(id); });

  function loadSettings() {
    try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") || {}; }
    catch (e) { return {}; }
  }
  function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }

  /* ── IndexedDB ──────────────────────────────────────────────────────── */
  var dbPromise = null;
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open("keepCloneDB", 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        db.createObjectStore("notes", { keyPath: "id" });
        db.createObjectStore("folders", { keyPath: "id" });
        db.createObjectStore("attachments", { keyPath: "id" }); // meta + blob
        db.createObjectStore("meta", { keyPath: "key" });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbPromise;
  }
  function idb(store, mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(store, mode);
        var req = fn(tx.objectStore(store));
        tx.oncomplete = function () { resolve(req && req.result); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
    });
  }
  function idbAll(store) { return idb(store, "readonly", function (s) { return s.getAll(); }); }
  function idbPut(store, value) { return idb(store, "readwrite", function (s) { return s.put(value); }); }
  function idbDelete(store, key) { return idb(store, "readwrite", function (s) { return s.delete(key); }); }

  function loadAll() {
    return Promise.all([idbAll("notes"), idbAll("folders"), idbAll("attachments"),
      idb("meta", "readonly", function (s) { return s.get("tombstones"); })])
    .then(function (r) {
      state.notes = (r[0] || []).map(makeNote);
      state.folders = (r[1] || []).map(makeFolder);
      state.attachments = (r[2] || []).map(makeAttachment);
      (r[2] || []).forEach(function (rec) { if (rec.blob) blobCache[rec.id] = rec.blob; });
      if (r[3] && r[3].value) state.tombstones = r[3].value;
      if (!state.tombstones.notes) state.tombstones = { notes: [], folders: [], attachments: [] };
    });
  }
  function persistMeta() {
    return Promise.all([
      Promise.all(state.notes.map(function (n) { return idbPut("notes", n); })),
      Promise.all(state.folders.map(function (f) { return idbPut("folders", f); })),
      Promise.all(state.attachments.map(function (a) {
        return idbPut("attachments", Object.assign({}, a, { blob: blobCache[a.id] || null }));
      })),
      idbPut("meta", { key: "tombstones", value: state.tombstones }),
    ]).catch(function (err) { toast("Could not save on this device: " + err.message); });
  }
  /* After a merge, remove local records that no longer exist in state. */
  function reconcileDb() {
    function prune(store, keepIds) {
      return idbAll(store).then(function (rows) {
        return Promise.all((rows || []).filter(function (r) { return !keepIds[r.id]; })
          .map(function (r) { return idbDelete(store, r.id); }));
      });
    }
    var keep = { notes: {}, folders: {}, attachments: {} };
    state.notes.forEach(function (n) { keep.notes[n.id] = 1; });
    state.folders.forEach(function (f) { keep.folders[f.id] = 1; });
    state.attachments.forEach(function (a) { keep.attachments[a.id] = 1; });
    Object.keys(blobCache).forEach(function (id) {
      if (!keep.attachments[id]) { delete blobCache[id]; revokeUrl(id); }
    });
    return Promise.all([prune("notes", keep.notes), prune("folders", keep.folders),
      prune("attachments", keep.attachments)]).then(persistMeta);
  }
  function revokeUrl(id) {
    if (blobUrls[id]) { URL.revokeObjectURL(blobUrls[id]); delete blobUrls[id]; }
  }
  function attachmentUrl(att) {
    if (blobUrls[att.id]) return blobUrls[att.id];
    var blob = blobCache[att.id];
    if (!blob) return "";
    blobUrls[att.id] = URL.createObjectURL(blob);
    return blobUrls[att.id];
  }

  /* ── Small UI helpers ───────────────────────────────────────────────── */
  var toastTimer = null;
  function toast(message, actionLabel, actionFn) {
    els.toast.innerHTML = "";
    els.toast.appendChild(document.createTextNode(message));
    if (actionLabel && actionFn) {
      var b = document.createElement("button");
      b.type = "button"; b.textContent = actionLabel;
      b.onclick = function () { hideToast(); actionFn(); };
      els.toast.appendChild(b);
    }
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 5600);
  }
  function hideToast() { els.toast.hidden = true; }
  function fmtDate(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return "";
    var today = new Date();
    return d.toDateString() === today.toDateString()
      ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : d.toLocaleDateString([], { day: "numeric", month: "short",
          year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
  }
  function fmtReminder(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return "";
    return d.toLocaleString([], { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  }
  function folderName(id) {
    var f = state.folders.filter(function (x) { return x.id === id; })[0];
    return f ? f.name : "";
  }
  function findNote(id) { return state.notes.filter(function (n) { return n.id === id; })[0]; }
  function noteAttachments(note) {
    return note.attachmentIds.map(function (id) {
      return state.attachments.filter(function (a) { return a.id === id; })[0];
    }).filter(Boolean);
  }
  function touch(item) { item.updatedAt = new Date().toISOString(); }
  function persistAndRender(scheduleSync) {
    persistMeta(); render();
    if (scheduleSync !== false) queueAutoSync();
  }

  function applySettings() {
    var theme = settings.theme ||
      (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    document.documentElement.setAttribute("data-theme", theme);
    els.notesGrid.classList.toggle("is-list", settings.viewMode === "list");
    els.viewToggleBtn.textContent = settings.viewMode === "list" ? "☰" : "▦";
  }

  /* ── Rendering ──────────────────────────────────────────────────────── */
  function render() {
    var counts = { all: 0, unfiled: 0, pinned: 0, reminders: 0, archived: 0, trashed: 0 };
    var tags = {};
    state.notes.forEach(function (n) {
      if (n.trashed) counts.trashed++;
      else if (n.archived) counts.archived++;
      else {
        counts.all++;
        if (!n.folderId) counts.unfiled++;
        if (n.pinned) counts.pinned++;
      }
      if (n.reminder && !n.trashed) counts.reminders++;
      if (!n.trashed) n.tags.forEach(function (t) { tags[t] = (tags[t] || 0) + 1; });
    });
    els.countAll.textContent = counts.all;
    els.countUnfiled.textContent = counts.unfiled;
    els.countPinned.textContent = counts.pinned;
    els.countReminders.textContent = counts.reminders;
    els.countArchived.textContent = counts.archived;
    els.countTrashed.textContent = counts.trashed;

    var fCounts = folderCounts(state.notes, state.folders);
    var sortedFolders = state.folders.slice().sort(function (a, b) { return a.name.localeCompare(b.name); });
    els.folderList.innerHTML = sortedFolders.length ? sortedFolders.map(function (f) {
      return '<div class="folder-row' + (view === "folder:" + f.id ? " is-active" : "") + '">' +
        '<button type="button" class="folder-main" data-folder="' + f.id + '">' +
        '<span class="folder-name">📁 ' + escapeHtml(f.name) + '</span>' +
        '<span class="count">' + (fCounts[f.id] || 0) + "</span></button>" +
        '<span class="folder-actions">' +
        '<button type="button" data-folder-rename="' + f.id + '" title="Rename folder">✏️</button>' +
        '<button type="button" data-folder-delete="' + f.id + '" title="Delete folder">🗑️</button>' +
        "</span></div>";
    }).join("") : '<span class="muted small">No folders yet</span>';

    els.mobileFolderSelect.innerHTML =
      '<option value="">📁 Folders…</option>' +
      sortedFolders.map(function (f) {
        return '<option value="' + f.id + '"' + (view === "folder:" + f.id ? " selected" : "") +
          ">" + escapeHtml(f.name) + " (" + (fCounts[f.id] || 0) + ")</option>";
      }).join("");

    var tagNames = Object.keys(tags).sort();
    els.tagCloud.innerHTML = tagNames.length ? tagNames.map(function (t) {
      return '<button type="button" class="tag-chip' + (t === activeTag ? " is-active" : "") +
        '" data-tag="' + escapeHtml(t) + '">#' + escapeHtml(t) + " " + tags[t] + "</button>";
    }).join("") : '<span class="muted small">No labels yet</span>';

    document.querySelectorAll("[data-view]").forEach(function (b) {
      b.classList.toggle("is-active", b.getAttribute("data-view") === view);
    });
    var headings = { all: "All notes", unfiled: "Unfiled", pinned: "Pinned",
      reminders: "Reminders", archived: "Archive", trashed: "Trash" };
    els.notesHeading.textContent = activeTag ? "#" + activeTag :
      view.indexOf("folder:") === 0 ? "📁 " + (folderName(view.slice(7)) || "Folder") : headings[view];

    var folderNames = {};
    state.folders.forEach(function (f) { folderNames[f.id] = f.name; });
    var notes = filterNotes(state.notes, { view: view, query: query, tag: activeTag, folderNames: folderNames });
    els.notesMeta.textContent = notes.length + (notes.length === 1 ? " note" : " notes") +
      (query ? " matching “" + query + "”" : "");
    els.emptyState.hidden = notes.length > 0;
    els.notesGrid.hidden = notes.length === 0;
    if (!notes.length) {
      els.emptyTitle.textContent = query || activeTag ? "Nothing matches" :
        view === "trashed" ? "Trash is empty" :
        view === "archived" ? "Nothing archived" :
        view === "pinned" ? "No pinned notes" :
        view === "reminders" ? "No reminders" :
        view === "unfiled" ? "Everything is filed" : "No notes yet";
      els.emptyText.textContent = query || activeTag
        ? "Try a different search or clear the label filter."
        : "Create a note — it saves automatically on this device.";
    }

    els.notesGrid.innerHTML = notes.map(function (n) {
      var atts = noteAttachments(n);
      var images = atts.filter(function (a) { return a.kind === "image"; });
      var audios = atts.filter(function (a) { return a.kind === "audio"; });
      var imgHtml = images.length
        ? '<div class="note-images' + (images.length === 1 ? " single" : "") + '">' +
          images.slice(0, 4).map(function (a) {
            var url = attachmentUrl(a);
            return url ? '<img src="' + url + '" alt="' + escapeHtml(a.name) + '" loading="lazy">'
                       : '<img alt="' + escapeHtml(a.name) + ' (sync to download)">';
          }).join("") + "</div>"
        : "";
      var audioHtml = audios.length
        ? '<div class="note-audio">' + audios.map(function (a) {
            var url = attachmentUrl(a);
            return '<div class="audio-item"><span class="audio-name">🎵 ' + escapeHtml(a.name) + "</span>" +
              (url ? '<audio controls preload="metadata" src="' + url + '"></audio>'
                   : '<span class="muted small">Sync with Drive to download this audio.</span>') + "</div>";
          }).join("") + "</div>"
        : "";
      var chips = "";
      if (n.folderId) chips += '<span class="meta-chip">📁 ' + escapeHtml(folderName(n.folderId)) + "</span>";
      if (n.reminder) {
        var overdue = new Date(n.reminder) < new Date();
        chips += '<span class="meta-chip' + (overdue ? " reminder-overdue" : "") + '">⏰ ' +
          escapeHtml(fmtReminder(n.reminder)) + "</span>";
      }
      var bodyText = n.body.replace(/^\s*[-*]\s+\[ \]\s+/gm, "☐ ").replace(/^\s*[-*]\s+\[[xX]\]\s+/gm, "☑ ");
      var actions = n.trashed
        ? '<button type="button" data-action="restore">Restore</button>' +
          '<button type="button" data-action="delete-forever">Delete</button>'
        : '<button type="button" data-action="pin">' + (n.pinned ? "Unpin" : "Pin") + "</button>" +
          '<button type="button" data-action="duplicate">Copy</button>' +
          '<button type="button" data-action="archive">' + (n.archived ? "Unarchive" : "Archive") + "</button>" +
          '<button type="button" data-action="trash">Trash</button>';
      return '<article class="note-card" data-id="' + n.id + '" tabindex="0" style="--note-colour:' +
        escapeHtml(n.colour) + '">' + imgHtml +
        (n.pinned && !n.trashed ? '<span class="pin-badge">Pinned</span>' : "") +
        '<h3 class="note-title">' + escapeHtml(n.title || "Untitled") + "</h3>" +
        (bodyText ? '<p class="note-body">' + escapeHtml(bodyText) + "</p>" : "") +
        audioHtml +
        (chips ? '<div class="note-meta-chips">' + chips + "</div>" : "") +
        (n.tags.length ? '<div class="note-tags">' + n.tags.map(function (t) {
            return '<span class="note-tag">#' + escapeHtml(t) + "</span>"; }).join("") + "</div>" : "") +
        '<div class="note-foot"><span class="note-date">' + fmtDate(n.updatedAt) + "</span>" +
        '<span class="card-actions">' + actions + "</span></div></article>";
    }).join("");
  }

  /* ── Note & folder actions ──────────────────────────────────────────── */
  function createNote() {
    var note = makeNote({
      colour: COLOURS[state.notes.length % COLOURS.length],
      folderId: view.indexOf("folder:") === 0 ? view.slice(7) : "",
    });
    state.notes.unshift(note);
    persistAndRender();
    openEditor(note.id);
    setTimeout(function () { els.editorTitle.focus(); }, 50);
  }
  function deleteAttachmentRecord(att, silent) {
    state.attachments = state.attachments.filter(function (a) { return a.id !== att.id; });
    state.tombstones.attachments.push({ id: att.id, deletedAt: new Date().toISOString(),
      driveFileId: att.driveFileId || "" });
    delete blobCache[att.id]; revokeUrl(att.id);
    idbDelete("attachments", att.id);
    if (!silent) queueAutoSync();
  }
  function cardAction(action, id) {
    var note = findNote(id);
    if (!note) return;
    if (action === "pin") { note.pinned = !note.pinned; touch(note); persistAndRender(); }
    else if (action === "archive") {
      note.archived = !note.archived; touch(note); persistAndRender();
      toast(note.archived ? "Note archived" : "Note moved back to All notes");
    } else if (action === "duplicate") {
      var copy = makeNote(JSON.parse(JSON.stringify(note)));
      copy.id = uid("n"); copy.title = (note.title || "Untitled") + " copy";
      copy.createdAt = copy.updatedAt = new Date().toISOString(); copy.trashed = false;
      copy.attachmentIds = [];
      noteAttachments(note).forEach(function (a) {
        var dup = makeAttachment(Object.assign({}, a, { id: uid("a"), noteId: copy.id, driveFileId: "" }));
        dup.createdAt = dup.updatedAt = new Date().toISOString();
        state.attachments.push(dup);
        if (blobCache[a.id]) blobCache[dup.id] = blobCache[a.id];
        copy.attachmentIds.push(dup.id);
      });
      state.notes.unshift(copy); persistAndRender(); toast("Note duplicated");
    } else if (action === "trash") {
      note.trashed = true; touch(note); persistAndRender();
      toast("Moved to trash", "Undo", function () {
        note.trashed = false; touch(note); persistAndRender();
      });
    } else if (action === "restore") {
      note.trashed = false; touch(note); persistAndRender(); toast("Note restored");
    } else if (action === "delete-forever") {
      if (!window.confirm("Delete this note and its attachments forever? This cannot be undone.")) return;
      noteAttachments(note).slice().forEach(function (a) { deleteAttachmentRecord(a, true); });
      state.notes = state.notes.filter(function (n) { return n.id !== id; });
      state.tombstones.notes.push({ id: id, deletedAt: new Date().toISOString() });
      idbDelete("notes", id);
      persistAndRender(); toast("Note deleted forever");
    }
  }
  function createFolder() {
    var name = window.prompt("Folder name:");
    if (name == null) return;
    name = name.trim();
    if (!name) { toast("Give the folder a name first."); return; }
    if (state.folders.some(function (f) { return f.name.toLowerCase() === name.toLowerCase(); })) {
      toast("A folder with that name already exists."); return;
    }
    var folder = makeFolder({ name: name });
    state.folders.push(folder);
    view = "folder:" + folder.id;
    persistAndRender();
    toast("Folder “" + name + "” created");
  }
  function renameFolder(id) {
    var folder = state.folders.filter(function (f) { return f.id === id; })[0];
    if (!folder) return;
    var name = window.prompt("Rename folder:", folder.name);
    if (name == null) return;
    name = name.trim();
    if (!name) { toast("Give the folder a name first."); return; }
    folder.name = name; touch(folder); persistAndRender();
  }
  function deleteFolder(id) {
    var folder = state.folders.filter(function (f) { return f.id === id; })[0];
    if (!folder) return;
    var inside = state.notes.filter(function (n) { return n.folderId === id && !n.trashed; }).length;
    if (!window.confirm("Delete folder “" + folder.name + "”?" +
        (inside ? " Its " + inside + " note(s) will move to Unfiled, not be deleted." : ""))) return;
    state.notes.forEach(function (n) {
      if (n.folderId === id) { n.folderId = ""; touch(n); }
    });
    state.folders = state.folders.filter(function (f) { return f.id !== id; });
    state.tombstones.folders.push({ id: id, deletedAt: new Date().toISOString() });
    idbDelete("folders", id);
    if (view === "folder:" + id) view = "all";
    persistAndRender();
    toast("Folder deleted; its notes are now Unfiled");
  }

  /* ── Editor ─────────────────────────────────────────────────────────── */
  function renderFolderOptions(selectedId) {
    var sorted = state.folders.slice().sort(function (a, b) { return a.name.localeCompare(b.name); });
    els.editorFolder.innerHTML = '<option value="">📥 Unfiled</option>' + sorted.map(function (f) {
      return '<option value="' + f.id + '"' + (f.id === selectedId ? " selected" : "") +
        ">📁 " + escapeHtml(f.name) + "</option>";
    }).join("");
  }
  function renderEditorAttachments(note) {
    var atts = noteAttachments(note);
    var images = atts.filter(function (a) { return a.kind === "image"; });
    var audios = atts.filter(function (a) { return a.kind === "audio"; });
    var html = "";
    if (images.length) {
      html += '<div class="att-images">' + images.map(function (a) {
        var url = attachmentUrl(a);
        return '<div class="att-image">' +
          (url ? '<img src="' + url + '" alt="' + escapeHtml(a.name) + '" data-lightbox="' + a.id + '">'
               : '<img alt="' + escapeHtml(a.name) + ' (sync to download)">') +
          '<button type="button" class="att-remove" data-remove-att="' + a.id +
          '" title="Remove image" aria-label="Remove image">×</button></div>';
      }).join("") + "</div>";
    }
    html += audios.map(function (a) {
      var url = attachmentUrl(a);
      return '<div class="att-audio"><span class="audio-name">🎵 ' + escapeHtml(a.name) + "</span>" +
        (url ? '<audio controls preload="metadata" src="' + url + '"></audio>'
             : '<span class="muted small">Sync with Drive to download.</span>') +
        '<button type="button" class="att-remove" data-remove-att="' + a.id +
        '" title="Remove audio" aria-label="Remove audio">×</button></div>';
    }).join("");
    els.editorAttachments.innerHTML = html;
  }
  function renderEditorMeta(note) {
    els.wordCount.textContent = countWords(note.body) + " words";
    els.editorPinBtn.textContent = note.pinned ? "Unpin" : "Pin";
    els.editorArchiveBtn.textContent = note.archived ? "Unarchive" : "Archive";
    els.editorDeleteBtn.textContent = note.trashed ? "Restore" : "Trash";
    els.colourRow.innerHTML = COLOURS.map(function (c) {
      return '<button type="button" class="swatch' + (c === note.colour ? " is-active" : "") +
        '" data-colour="' + c + '" style="background:' + c + '" aria-label="Colour ' + c + '"></button>';
    }).join("");
    renderFolderOptions(note.folderId);
    renderEditorAttachments(note);
  }
  function openEditor(id) {
    var note = findNote(id);
    if (!note) return;
    editingId = id; previewing = false;
    els.editorTitle.value = note.title;
    els.editorBody.value = note.body;
    els.editorTags.value = note.tags.join(", ");
    els.editorReminder.value = note.reminder ? note.reminder.slice(0, 16) : "";
    els.editorPreview.hidden = true;
    els.editorBody.hidden = false;
    els.previewToggleBtn.textContent = "Preview";
    els.editorSaved.textContent = "Saved on this device";
    renderEditorMeta(note);
    els.editorBackdrop.hidden = false;
    document.body.style.overflow = "hidden";
  }
  function closeEditor() {
    stopRecording(true);
    var note = findNote(editingId);
    if (note && !note.title.trim() && !note.body.trim() && !note.tags.length &&
        !note.attachmentIds.length && !note.reminder) {
      state.notes = state.notes.filter(function (n) { return n.id !== note.id; });
      idbDelete("notes", note.id);
      persistMeta();
    }
    editingId = null;
    els.editorBackdrop.hidden = true;
    document.body.style.overflow = "";
    render();
  }
  function editorChanged() {
    var note = findNote(editingId);
    if (!note) return;
    note.title = els.editorTitle.value;
    note.body = els.editorBody.value;
    note.tags = normaliseTags(els.editorTags.value);
    note.folderId = els.editorFolder.value || "";
    note.reminder = els.editorReminder.value
      ? new Date(els.editorReminder.value).toISOString() : "";
    touch(note);
    persistMeta(); render(); renderEditorMeta(note);
    els.editorSaved.textContent = "Saved " +
      new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
    if (previewing) els.editorPreview.innerHTML = renderMarkdown(note.body);
    queueAutoSync();
  }
  function wrapSelection(before, after, placeholder) {
    var ta = els.editorBody, start = ta.selectionStart, end = ta.selectionEnd;
    var selected = ta.value.slice(start, end) || placeholder;
    ta.value = ta.value.slice(0, start) + before + selected + after + ta.value.slice(end);
    ta.focus();
    ta.setSelectionRange(start + before.length, start + before.length + selected.length);
    editorChanged();
  }
  function prefixLine(prefix) {
    var ta = els.editorBody, start = ta.selectionStart;
    var lineStart = ta.value.lastIndexOf("\n", start - 1) + 1;
    ta.value = ta.value.slice(0, lineStart) + prefix + ta.value.slice(lineStart);
    ta.focus(); ta.setSelectionRange(start + prefix.length, start + prefix.length);
    editorChanged();
  }

  /* ── Attachments: images (compressed) + audio ───────────────────────── */
  function compressImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var scale = Math.min(1, MAX_IMAGE_DIM / Math.max(img.naturalWidth, img.naturalHeight));
        if (scale === 1 && file.size < 600 * 1024) { resolve(file); return; }
        var canvas = document.createElement("canvas");
        canvas.width = Math.round(img.naturalWidth * scale);
        canvas.height = Math.round(img.naturalHeight * scale);
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        var type = file.type === "image/png" ? "image/png" : "image/jpeg";
        canvas.toBlob(function (blob) {
          if (!blob) { reject(new Error("Could not process that image.")); return; }
          resolve(blob.size < file.size ? blob : file);
        }, type, 0.82);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("That image could not be read.")); };
      img.src = url;
    });
  }
  function addAttachment(note, kind, blob, name) {
    var att = makeAttachment({ noteId: note.id, kind: kind, name: name,
      mime: blob.type || (kind === "audio" ? "audio/webm" : "image/jpeg"), size: blob.size });
    state.attachments.push(att);
    blobCache[att.id] = blob;
    note.attachmentIds.push(att.id);
    touch(note);
    idbPut("attachments", Object.assign({}, att, { blob: blob }));
    persistMeta(); render(); renderEditorAttachments(note); queueAutoSync();
    return att;
  }
  function handleFiles(files) {
    var note = findNote(editingId);
    if (!note || !files || !files.length) return;
    Array.prototype.forEach.call(files, function (file) {
      if (file.type.indexOf("image/") === 0) {
        if (file.size > MAX_IMAGE_INPUT) { toast("“" + file.name + "” is over 25 MB — too large to add."); return; }
        compressImage(file).then(function (blob) {
          addAttachment(note, "image", blob, file.name || "Image");
          toast("Image added");
        }).catch(function (err) { toast(err.message); });
      } else if (file.type.indexOf("audio/") === 0) {
        if (file.size > MAX_AUDIO_INPUT) { toast("“" + file.name + "” is over 50 MB — too large to add."); return; }
        addAttachment(note, "audio", file, file.name || "Audio");
        toast("Audio added");
      } else {
        toast("Only image and audio files can be attached.");
      }
    });
  }
  function removeAttachment(id) {
    var note = findNote(editingId);
    var att = state.attachments.filter(function (a) { return a.id === id; })[0];
    if (!att) return;
    if (note) {
      note.attachmentIds = note.attachmentIds.filter(function (x) { return x !== id; });
      touch(note);
    }
    deleteAttachmentRecord(att);
    persistMeta(); render();
    if (note) renderEditorAttachments(note);
    toast("Attachment removed");
  }

  /* Voice recording */
  function recordSupported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  }
  function startRecording() {
    if (!recordSupported()) {
      toast("Voice recording isn’t supported in this browser. You can still add an audio file.");
      return;
    }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      var mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"]
        .filter(function (m) { return MediaRecorder.isTypeSupported(m); })[0];
      mediaRecorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      recordChunks = [];
      mediaRecorder.ondataavailable = function (e) { if (e.data.size) recordChunks.push(e.data); };
      mediaRecorder.onstop = function () {
        stream.getTracks().forEach(function (t) { t.stop(); });
        clearInterval(recordTimer);
        els.recordStatus.hidden = true;
        els.recordBtn.classList.remove("recording");
        els.recordBtn.textContent = "🎙️ Record";
        var note = findNote(editingId);
        if (note && recordChunks.length && !mediaRecorder._discard) {
          var type = (mediaRecorder.mimeType || "audio/webm").split(";")[0];
          var blob = new Blob(recordChunks, { type: type });
          var stamp = new Date().toLocaleString([], { day: "numeric", month: "short",
            hour: "numeric", minute: "2-digit" });
          addAttachment(note, "audio", blob, "Voice note " + stamp);
          toast("Voice note added");
        }
        mediaRecorder = null;
      };
      mediaRecorder.start();
      recordStartedAt = Date.now();
      els.recordBtn.classList.add("recording");
      els.recordBtn.textContent = "⏹️ Stop";
      els.recordStatus.hidden = false;
      recordTimer = setInterval(function () {
        var s = Math.floor((Date.now() - recordStartedAt) / 1000);
        els.recordStatus.textContent = "Recording " +
          Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
      }, 250);
    }).catch(function () {
      toast("Microphone permission was denied, so recording can’t start.");
    });
  }
  function stopRecording(discard) {
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      mediaRecorder._discard = !!discard;
      mediaRecorder.stop();
    }
  }

  /* ── Google Drive sync ──────────────────────────────────────────────── */
  function setSyncUI(mode, message, hint) {
    var cls = "sync-dot" + (mode === "ok" ? " ok" : mode === "err" ? " err" : mode === "busy" ? " busy" : "");
    els.syncDot.className = cls;
    els.syncStatus.textContent = message;
    els.syncHint.textContent = hint || "";
    var signedIn = !!accessToken && Date.now() < tokenExpiresAt;
    [els.driveSignInBtn, els.mDriveSignInBtn].forEach(function (b) { b.hidden = signedIn; });
    [els.driveSyncBtn, els.mDriveSyncBtn].forEach(function (b) { b.hidden = !signedIn; });
    [els.driveSignOutBtn, els.mDriveSignOutBtn].forEach(function (b) { b.hidden = !signedIn; });
    els.driveSignInBtn.textContent = driveConfigured ? "Sign in with Google" : "Set up Drive sync";
    els.mSyncDot.className = cls;
    els.mSyncStatus.textContent = message;
    els.mDriveSignInBtn.textContent = driveConfigured ? "Sign in" : "Set up";
  }
  function refreshSyncUI() {
    if (!driveConfigured) {
      setSyncUI("warn", "Not set up yet. Everything saves on this device.",
        "Add your Google OAuth Client ID in config.js (see README) to enable Drive sync.");
      els.setupBanner.hidden = !!settings.bannerDismissed;
    } else if (accessToken && Date.now() < tokenExpiresAt) {
      setSyncUI("ok", "Signed in. " + (settings.lastSyncAt
        ? "Last synced " + fmtDate(settings.lastSyncAt) + "."
        : "Tap Sync now to create your Drive backup."),
        "Backup: “" + driveFileName + "” plus attachment files in your Drive.");
    } else {
      setSyncUI("warn", "Signed out. Everything saves on this device.",
        "Sign in to sync notes, folders, images and audio with your Google Drive.");
    }
  }
  function loadGis() {
    if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    if (gisLoading) return gisLoading;
    gisLoading = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client";
      s.async = true; s.defer = true;
      s.onload = resolve;
      s.onerror = function () { gisLoading = null; reject(new Error("Could not load Google sign-in. Check your connection.")); };
      document.head.appendChild(s);
    });
    return gisLoading;
  }
  function signIn() {
    if (!driveConfigured) {
      els.setupBanner.hidden = false;
      toast("Add your Google Client ID in config.js first — see the README.");
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    setSyncUI("busy", "Opening Google sign-in…");
    loadGis().then(function () {
      if (!tokenClient) {
        tokenClient = google.accounts.oauth2.initTokenClient({
          client_id: config.googleClientId,
          scope: DRIVE_SCOPE,
          callback: function (resp) {
            if (resp && resp.access_token) {
              accessToken = resp.access_token;
              tokenExpiresAt = Date.now() + (Number(resp.expires_in || 3600) - 60) * 1000;
              refreshSyncUI();
              syncNow();
            } else {
              setSyncUI("err", "Sign-in didn’t complete. Please try again.");
            }
          },
          error_callback: function () {
            setSyncUI("err", "Sign-in was closed or blocked. Allow popups for this site and try again.");
          },
        });
      }
      tokenClient.requestAccessToken({ prompt: "" });
    }).catch(function (err) { setSyncUI("err", err.message); });
  }
  function signOut() {
    if (accessToken && window.google && google.accounts) {
      try { google.accounts.oauth2.revoke(accessToken, function () {}); } catch (e) {}
    }
    accessToken = null; tokenExpiresAt = 0; driveFileId = null;
    refreshSyncUI();
    toast("Signed out of Google Drive. Everything remains on this device.");
  }
  function driveFetch(url, options) {
    options = options || {};
    options.headers = Object.assign({}, options.headers || {}, { Authorization: "Bearer " + accessToken });
    return fetch(url, options).then(function (res) {
      if (res.status === 401) {
        accessToken = null; tokenExpiresAt = 0;
        var e = new Error("Your Google session expired. Sign in again to sync."); e.code = 401; throw e;
      }
      if (!res.ok) {
        return res.text().then(function (t) {
          throw new Error("Drive request failed (" + res.status + "). " + t.slice(0, 160));
        });
      }
      return res;
    });
  }
  function findDriveFileByName(name) {
    var q = "name = '" + name.replace(/'/g, "\\'") + "' and trashed = false";
    var url = "https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent(q) +
      "&spaces=drive&fields=" + encodeURIComponent("files(id,name,modifiedTime)") + "&pageSize=5";
    return driveFetch(url).then(function (r) { return r.json(); }).then(function (data) {
      return data.files && data.files[0] ? data.files[0].id : null;
    });
  }
  function downloadMetadata(id) {
    return driveFetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(id) + "?alt=media")
      .then(function (r) { return r.text(); })
      .then(function (text) {
        if (!text.trim()) return { notes: [], folders: [], attachments: [], tombstones: {} };
        var p = JSON.parse(text);
        return { notes: p.notes || [], folders: p.folders || [],
          attachments: p.attachments || [], tombstones: p.tombstones || {} };
      });
  }
  function multipartUpload(id, metadata, blob, contentType) {
    var boundary = "keepclone_" + Math.random().toString(36).slice(2);
    var body = new Blob([
      "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
        JSON.stringify(metadata) + "\r\n--" + boundary +
        "\r\nContent-Type: " + contentType + "\r\n\r\n",
      blob,
      "\r\n--" + boundary + "--",
    ]);
    var url = id
      ? "https://www.googleapis.com/upload/drive/v3/files/" + encodeURIComponent(id) + "?uploadType=multipart&fields=id,name,modifiedTime"
      : "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime";
    return driveFetch(url, {
      method: id ? "PATCH" : "POST",
      headers: { "Content-Type": "multipart/related; boundary=" + boundary },
      body: body,
    }).then(function (r) { return r.json(); });
  }
  function uploadMetadata(id) {
    var payload = JSON.stringify({
      app: "keep-clone-app", version: 1, exportedAt: new Date().toISOString(),
      notes: state.notes, folders: state.folders, attachments: state.attachments,
      tombstones: state.tombstones,
    }, null, 2);
    var metadata = id ? { name: driveFileName } : { name: driveFileName, mimeType: "application/json" };
    return multipartUpload(id, metadata, new Blob([payload], { type: "application/json" }), "application/json")
      .then(function (data) { driveFileId = data.id || driveFileId; return data; });
  }
  /* Upload attachments that have a local blob but no Drive file yet.
     Runs sequentially to stay gentle on the API and show progress. */
  function uploadMissingAttachments() {
    var pending = state.attachments.filter(function (a) { return !a.driveFileId && blobCache[a.id]; });
    var chain = Promise.resolve();
    pending.forEach(function (att, i) {
      chain = chain.then(function () {
        setSyncUI("busy", "Uploading attachment " + (i + 1) + " of " + pending.length + "…");
        return multipartUpload(null,
          { name: attachmentDriveName(att), mimeType: att.mime,
            description: "Keep Clone attachment: " + att.name },
          blobCache[att.id], att.mime)
        .then(function (data) { att.driveFileId = data.id; });
      });
    });
    return chain;
  }
  function downloadMissingAttachments() {
    var pending = state.attachments.filter(function (a) { return a.driveFileId && !blobCache[a.id]; });
    var chain = Promise.resolve();
    pending.forEach(function (att, i) {
      chain = chain.then(function () {
        setSyncUI("busy", "Downloading attachment " + (i + 1) + " of " + pending.length + "…");
        return driveFetch("https://www.googleapis.com/drive/v3/files/" +
            encodeURIComponent(att.driveFileId) + "?alt=media")
          .then(function (r) { return r.blob(); })
          .then(function (blob) {
            blobCache[att.id] = blob;
            att.size = blob.size;
            return idbPut("attachments", Object.assign({}, att, { blob: blob }));
          })
          .catch(function (err) {
            if (err.code === 401) throw err;
            /* One missing attachment shouldn't block the whole sync. */
          });
      });
    });
    return chain;
  }
  function deleteTombstonedDriveFiles() {
    var pending = (state.tombstones.attachments || []).filter(function (t) { return t.driveFileId && !t.driveDeleted; });
    var chain = Promise.resolve();
    pending.forEach(function (t) {
      chain = chain.then(function () {
        return driveFetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(t.driveFileId),
          { method: "DELETE" })
          .then(function () { t.driveDeleted = true; })
          .catch(function (err) {
            if (err.code === 401) throw err;
            t.driveDeleted = true; // already gone / inaccessible — don't retry forever
          });
      });
    });
    return chain;
  }
  function syncNow() {
    if (!driveConfigured) { signIn(); return Promise.resolve(); }
    if (!accessToken || Date.now() >= tokenExpiresAt) {
      setSyncUI("warn", "Sign in to sync with Google Drive.");
      signIn();
      return Promise.resolve();
    }
    if (syncing) { syncQueued = true; return Promise.resolve(); }
    syncing = true;
    setSyncUI("busy", "Syncing with Google Drive…");
    var findMeta = driveFileId ? Promise.resolve(driveFileId) : findDriveFileByName(driveFileName);
    return findMeta.then(function (id) {
      driveFileId = id;
      if (!id) {
        return uploadMissingAttachments().then(function () { return uploadMetadata(null); });
      }
      return downloadMetadata(id).then(function (remote) {
        var merged = mergeData(
          { notes: state.notes, folders: state.folders, attachments: state.attachments, tombstones: state.tombstones },
          remote);
        state.notes = merged.notes; state.folders = merged.folders;
        state.attachments = merged.attachments; state.tombstones = merged.tombstones;
        return reconcileDb();
      }).then(function () {
        render();
        var note = findNote(editingId);
        if (note) renderEditorMeta(note);
        return downloadMissingAttachments();
      }).then(function () {
        return uploadMissingAttachments();
      }).then(function () {
        return deleteTombstonedDriveFiles();
      }).then(function () {
        return uploadMetadata(driveFileId);
      });
    }).then(function () {
      settings.lastSyncAt = new Date().toISOString(); saveSettings();
      persistMeta(); render();
      var note = findNote(editingId);
      if (note) renderEditorAttachments(note);
      setSyncUI("ok", "Synced with Google Drive · " +
        new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
        "Backup: “" + driveFileName + "” plus attachment files in your Drive.");
    }).catch(function (err) {
      setSyncUI("err", err.message || "Sync failed. Everything is safe on this device.",
        err.code === 401 ? "Tap Sign in to reconnect." : "Check your connection and tap Sync now to retry.");
      if (err.code === 401) {
        [els.driveSignInBtn, els.mDriveSignInBtn].forEach(function (b) { b.hidden = false; b.textContent = "Sign in again"; });
        [els.driveSyncBtn, els.mDriveSyncBtn, els.driveSignOutBtn, els.mDriveSignOutBtn]
          .forEach(function (b) { b.hidden = true; });
      }
    }).then(function () {
      syncing = false;
      if (syncQueued) { syncQueued = false; queueAutoSync(); }
    });
  }
  function queueAutoSync() {
    if (!config.autoSync || !driveConfigured || !accessToken || Date.now() >= tokenExpiresAt) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncNow, 3000);
  }

  /* ── Reminders ──────────────────────────────────────────────────────── */
  function checkReminders() {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    var notified = settings.notifiedReminders || {};
    var now = Date.now(), changed = false;
    state.notes.forEach(function (n) {
      if (!n.reminder || n.trashed) return;
      var when = new Date(n.reminder).getTime();
      var key = n.id + "@" + n.reminder;
      if (when <= now && when > now - 24 * 3600 * 1000 && !notified[key]) {
        notified[key] = 1; changed = true;
        try {
          new Notification("⏰ " + (n.title || "Reminder"), {
            body: n.body.slice(0, 120) || "Keep Clone reminder",
          });
        } catch (e) { /* notifications are a bonus */ }
      }
    });
    if (changed) { settings.notifiedReminders = notified; saveSettings(); }
  }

  /* ── Events ─────────────────────────────────────────────────────────── */
  $("newNoteBtn").addEventListener("click", createNote);
  $("newNoteBtnMobile").addEventListener("click", createNote);
  $("emptyNewBtn").addEventListener("click", createNote);
  $("newFolderBtn").addEventListener("click", createFolder);
  $("newFolderBtnMobile").addEventListener("click", createFolder);
  document.querySelectorAll("[data-view]").forEach(function (b) {
    b.addEventListener("click", function () { view = b.getAttribute("data-view"); render(); });
  });
  els.folderList.addEventListener("click", function (e) {
    var rename = e.target.closest("[data-folder-rename]");
    var del = e.target.closest("[data-folder-delete]");
    var main = e.target.closest("[data-folder]");
    if (rename) renameFolder(rename.getAttribute("data-folder-rename"));
    else if (del) deleteFolder(del.getAttribute("data-folder-delete"));
    else if (main) { view = "folder:" + main.getAttribute("data-folder"); render(); }
  });
  els.mobileFolderSelect.addEventListener("change", function () {
    if (els.mobileFolderSelect.value) {
      view = "folder:" + els.mobileFolderSelect.value;
      render();
    }
  });
  els.tagCloud.addEventListener("click", function (e) {
    var chip = e.target.closest("[data-tag]");
    if (!chip) return;
    var t = chip.getAttribute("data-tag");
    activeTag = activeTag === t ? "" : t;
    render();
  });
  els.searchInput.addEventListener("input", function () { query = els.searchInput.value.trim(); render(); });
  els.viewToggleBtn.addEventListener("click", function () {
    settings.viewMode = settings.viewMode === "list" ? "grid" : "list";
    saveSettings(); applySettings();
  });
  els.themeToggleBtn.addEventListener("click", function () {
    settings.theme = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    saveSettings(); applySettings();
  });
  $("setupBannerClose").addEventListener("click", function () {
    settings.bannerDismissed = true; saveSettings(); els.setupBanner.hidden = true;
  });
  els.notesGrid.addEventListener("click", function (e) {
    if (e.target.closest("audio")) return;
    var card = e.target.closest(".note-card");
    if (!card) return;
    var id = card.getAttribute("data-id");
    var btn = e.target.closest("[data-action]");
    if (btn) { e.stopPropagation(); cardAction(btn.getAttribute("data-action"), id); }
    else openEditor(id);
  });
  els.notesGrid.addEventListener("keydown", function (e) {
    var card = e.target.closest(".note-card");
    if (card && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openEditor(card.getAttribute("data-id")); }
  });

  [els.editorTitle, els.editorBody, els.editorTags].forEach(function (input) {
    input.addEventListener("input", editorChanged);
  });
  els.editorFolder.addEventListener("change", editorChanged);
  els.editorReminder.addEventListener("change", function () {
    editorChanged();
    if (els.editorReminder.value && "Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().then(function (p) {
        toast(p === "granted"
          ? "Reminder set — you’ll get a browser notification while this app is open."
          : "Reminder set. It will show on the note; browser notifications are off.");
      });
    } else if (els.editorReminder.value) {
      toast("Reminder set for " + fmtReminder(new Date(els.editorReminder.value).toISOString()));
    }
  });
  $("clearReminderBtn").addEventListener("click", function () {
    els.editorReminder.value = ""; editorChanged();
  });
  $("editorDoneBtn").addEventListener("click", closeEditor);
  els.editorBackdrop.addEventListener("click", function (e) {
    if (e.target === els.editorBackdrop) closeEditor();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      if (!els.lightbox.hidden) els.lightbox.hidden = true;
      else if (!els.editorBackdrop.hidden) closeEditor();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault(); els.searchInput.focus();
    }
  });
  els.previewToggleBtn.addEventListener("click", function () {
    previewing = !previewing;
    els.editorPreview.hidden = !previewing;
    els.editorBody.hidden = previewing;
    els.previewToggleBtn.textContent = previewing ? "Edit" : "Preview";
    if (previewing) els.editorPreview.innerHTML = renderMarkdown(els.editorBody.value);
  });
  els.editorPreview.addEventListener("change", function (e) {
    var box = e.target.closest("[data-check-index]");
    if (!box) return;
    els.editorBody.value = toggleChecklistItem(els.editorBody.value, Number(box.getAttribute("data-check-index")));
    editorChanged();
  });
  document.querySelector(".format-bar").addEventListener("click", function (e) {
    var btn = e.target.closest("[data-format]");
    if (!btn) return;
    var kind = btn.getAttribute("data-format");
    if (kind === "bold") wrapSelection("**", "**", "bold text");
    else if (kind === "italic") wrapSelection("*", "*", "italic text");
    else if (kind === "heading") prefixLine("# ");
    else if (kind === "checklist") prefixLine("- [ ] ");
    else if (kind === "bullet") prefixLine("- ");
  });
  $("addImageBtn").addEventListener("click", function () { els.imageFileInput.click(); });
  $("addAudioBtn").addEventListener("click", function () { els.audioFileInput.click(); });
  els.imageFileInput.addEventListener("change", function () {
    handleFiles(els.imageFileInput.files); els.imageFileInput.value = "";
  });
  els.audioFileInput.addEventListener("change", function () {
    handleFiles(els.audioFileInput.files); els.audioFileInput.value = "";
  });
  els.recordBtn.addEventListener("click", function () {
    if (mediaRecorder && mediaRecorder.state !== "inactive") stopRecording(false);
    else startRecording();
  });
  els.editorAttachments.addEventListener("click", function (e) {
    var remove = e.target.closest("[data-remove-att]");
    if (remove) { removeAttachment(remove.getAttribute("data-remove-att")); return; }
    var img = e.target.closest("[data-lightbox]");
    if (img) {
      var att = state.attachments.filter(function (a) { return a.id === img.getAttribute("data-lightbox"); })[0];
      if (att && attachmentUrl(att)) {
        els.lightboxImg.src = attachmentUrl(att);
        els.lightbox.hidden = false;
      }
    }
  });
  $("lightboxClose").addEventListener("click", function () { els.lightbox.hidden = true; });
  els.lightbox.addEventListener("click", function (e) {
    if (e.target === els.lightbox) els.lightbox.hidden = true;
  });
  ["dragenter", "dragover"].forEach(function (ev) {
    els.editor.addEventListener(ev, function (e) {
      e.preventDefault(); els.editor.classList.add("drag-over");
    });
  });
  ["dragleave", "drop"].forEach(function (ev) {
    els.editor.addEventListener(ev, function (e) {
      e.preventDefault(); els.editor.classList.remove("drag-over");
    });
  });
  els.editor.addEventListener("drop", function (e) {
    if (e.dataTransfer && e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
  });
  els.editor.addEventListener("paste", function (e) {
    var files = [];
    if (e.clipboardData) {
      Array.prototype.forEach.call(e.clipboardData.items || [], function (item) {
        if (item.kind === "file") {
          var f = item.getAsFile();
          if (f) files.push(f);
        }
      });
    }
    if (files.length) { e.preventDefault(); handleFiles(files); }
  });
  els.colourRow.addEventListener("click", function (e) {
    var sw = e.target.closest("[data-colour]");
    var note = findNote(editingId);
    if (!sw || !note) return;
    note.colour = sw.getAttribute("data-colour"); touch(note);
    persistMeta(); render(); renderEditorMeta(note); queueAutoSync();
  });
  els.editorPinBtn.addEventListener("click", function () {
    cardAction("pin", editingId); renderEditorMeta(findNote(editingId));
  });
  els.editorArchiveBtn.addEventListener("click", function () {
    cardAction("archive", editingId); renderEditorMeta(findNote(editingId));
  });
  $("editorDuplicateBtn").addEventListener("click", function () { cardAction("duplicate", editingId); });
  els.editorDeleteBtn.addEventListener("click", function () {
    var note = findNote(editingId);
    if (!note) return;
    cardAction(note.trashed ? "restore" : "trash", editingId);
    closeEditor();
  });

  els.driveSignInBtn.addEventListener("click", signIn);
  els.driveSyncBtn.addEventListener("click", syncNow);
  els.driveSignOutBtn.addEventListener("click", signOut);
  els.mDriveSignInBtn.addEventListener("click", signIn);
  els.mDriveSyncBtn.addEventListener("click", syncNow);
  els.mDriveSignOutBtn.addEventListener("click", signOut);

  /* ── Init ───────────────────────────────────────────────────────────── */
  applySettings();
  loadAll().then(function () {
    if (!state.notes.length && !settings.seeded) {
      settings.seeded = true; saveSettings();
      var folder = makeFolder({ name: "Personal" });
      state.folders.push(folder);
      state.notes.push(makeNote({
        title: "Welcome to Keep Clone",
        body: "Your Google Keep-style notes app.\n\n- [ ] Create a note and file it in a folder\n- [ ] Add an image or record a voice note\n- [ ] Set a reminder\n- [ ] Set up Google Drive sync (see the README)\n\nEverything saves **automatically** on this device, and syncs to your Drive once you sign in.",
        tags: ["welcome"], pinned: true, colour: COLOURS[0], folderId: folder.id,
      }));
      persistMeta();
    }
    render();
    refreshSyncUI();
    checkReminders();
    setInterval(checkReminders, 30000);
  }).catch(function (err) {
    toast("Could not open local storage: " + err.message);
    render(); refreshSyncUI();
  });
})();
