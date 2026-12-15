/**
 * Alpine.js app — all state, routing, and view logic for the iCourse frontend.
 * References ICS.crypto, ICS.github, ICS.db, ICS.render globals.
 */

/* ── Gzip helpers (Compression Streams API) ── */
async function _gunzip(compressedBytes) {
  var ds = new DecompressionStream("gzip");
  var writer = ds.writable.getWriter();
  writer.write(compressedBytes);
  writer.close();
  var chunks = [];
  var reader = ds.readable.getReader();
  while (true) {
    var r = await reader.read();
    if (r.done) break;
    chunks.push(r.value);
  }
  var total = chunks.reduce(function(s, c) { return s + c.length; }, 0);
  var result = new Uint8Array(total);
  var offset = 0;
  for (var i = 0; i < chunks.length; i++) {
    result.set(chunks[i], offset);
    offset += chunks[i].length;
  }
  return result;
}

/* ── IndexedDB cache for decrypted shards (keyed by git blob sha) ────
   Shard contents are content-addressed: a shard's git blob sha changes
   only when its bytes change, so we can keep decrypted bytes around and
   skip the network + decrypt + decompress chain on subsequent loads.
*/
var _idbName = "ics_cache_v2";
// Cache the open Promise — every shard load fires _idbGet + _idbPut, and
// without this each call opens its own connection.  Reopening costs ~10ms
// on cold caches and accumulates fast over 100+ shard reads.
var _idbPromise = null;

function _idbOpen() {
  if (_idbPromise) return _idbPromise;
  _idbPromise = new Promise(function(resolve, reject) {
    var req = indexedDB.open(_idbName, 1);
    req.onupgradeneeded = function() { req.result.createObjectStore("blobs"); };
    req.onsuccess = function() { resolve(req.result); };
    req.onerror = function() {
      // Don't cache failed opens — next call retries cleanly.
      _idbPromise = null;
      reject(req.error);
    };
  });
  return _idbPromise;
}

async function _idbGet(key) {
  var db = await _idbOpen();
  return new Promise(function(resolve) {
    var tx = db.transaction("blobs", "readonly");
    var req = tx.objectStore("blobs").get(key);
    req.onsuccess = function() { resolve(req.result || null); };
    req.onerror = function() { resolve(null); };
  });
}

async function _idbPut(key, value) {
  var db = await _idbOpen();
  return new Promise(function(resolve) {
    var tx = db.transaction("blobs", "readwrite");
    tx.objectStore("blobs").put(value, key);
    tx.oncomplete = function() { resolve(); };
    tx.onerror = function() { resolve(); };
  });
}

/* ── Credential helpers (localStorage) ── */
const _LS = "ics_";
const _loadCreds = () => { try { return JSON.parse(localStorage.getItem(_LS + "creds")); } catch { return null; } };
const _saveCreds = (c) => localStorage.setItem(_LS + "creds", JSON.stringify(c));
const _loadSettings = () => { try { return JSON.parse(localStorage.getItem(_LS + "settings")) || {}; } catch { return {}; } };
const _saveSettings = (s) => localStorage.setItem(_LS + "settings", JSON.stringify(s));
/* Starred-course IDs are per-browser (localStorage). The school side
   doesn't need to know; the user just wants their favorites pinned to
   the top of their own view. */
const _loadStarred = () => {
  try { return new Set(JSON.parse(localStorage.getItem(_LS + "starred")) || []); }
  catch { return new Set(); }
};
const _saveStarred = (set) => localStorage.setItem(
  _LS + "starred", JSON.stringify(Array.from(set))
);

function _relativeTime(iso) {
  if (!iso) return "";
  const d = Date.now() - new Date(iso).getTime();
  const m = Math.floor(d / 60000);
  if (m < 1) return "just now";
  if (m < 60) return m + "m ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  const days = Math.floor(h / 24);
  if (days < 30) return days + "d ago";
  return new Date(iso).toLocaleDateString();
}

function _highlightSnippet(text, query, radius) {
  radius = radius || 60;
  if (!text || !query) return "";
  const plain = ICS.render.plainSnippet(text, 99999);
  const idx = plain.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return plain.slice(0, 120) + "...";
  const s = Math.max(0, idx - radius);
  const e = Math.min(plain.length, idx + query.length + radius);
  let snip = (s > 0 ? "..." : "") + plain.slice(s, e) + (e < plain.length ? "..." : "");
  const re = new RegExp("(" + query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")", "gi");
  return snip.replace(re, "<mark>$1</mark>");
}

function _formatTimestamp(seconds) {
  var sec = Math.max(0, Math.floor(seconds || 0));
  var h = Math.floor(sec / 3600);
  var m = Math.floor((sec % 3600) / 60);
  var s = sec % 60;
  function pad(n) { return String(n).padStart(2, "0"); }
  if (h > 0) return pad(h) + ":" + pad(m) + ":" + pad(s);
  return pad(m) + ":" + pad(s);
}

/* Three-state detail view: summary → transcript → ppt → summary.
   The button label always shows the *next* state so the user can read it
   as an action ("切换到转录"). */
const _DETAIL_VIEW_CYCLE = ["summary", "transcript", "ppt"];
const _DETAIL_VIEW_LABEL = {
  summary: "摘要",
  transcript: "转录",
  ppt: "PPT 识别",
};

/* ── Sharded loading helpers ── */
async function _loadShard(owner, repo, entry, password, token) {
  // Returns { bytes, downloaded: bool } — downloaded=true means we hit
  // the network; false means IndexedDB cache hit (instant).
  var cacheKey = "shard:" + entry.sha;
  var cached = await _idbGet(cacheKey);
  if (cached) return { bytes: cached, downloaded: false };

  var encBytes = await ICS.github.fetchBlobBytes(owner, repo, entry.sha, token);
  var gzipped = await ICS.crypto.decrypt(
    encBytes, password, ICS.crypto.NEW_ITERATIONS,
  );
  if (!ICS.crypto.isGzip(gzipped)) {
    throw new Error(
      "Shard '" + entry.name + "' decrypted to non-gzip bytes — wrong key?"
    );
  }
  var dbBytes = await _gunzip(gzipped);
  await _idbPut(cacheKey, dbBytes);
  return { bytes: dbBytes, downloaded: true };
}

async function _fetchAndDecryptIndex(owner, repo, indexSha, password, token) {
  var indexEnc = await ICS.github.fetchBlobBytes(owner, repo, indexSha, token);
  var indexBytes = await ICS.crypto.decrypt(
    indexEnc, password, ICS.crypto.NEW_ITERATIONS,
  );
  if (!ICS.crypto.isJsonObj(indexBytes)) {
    throw new Error("Shard index decrypted to non-JSON bytes — wrong key?");
  }
  return JSON.parse(new TextDecoder().decode(indexBytes));
}

async function _loadFromShardManifest(manifest, owner, repo, password, token, progress) {
  // 0) Check if the full merged DB is already cached for this commit SHA.
  //    If the data branch hasn't moved, we can skip ALL shard loading.
  var mergedKey = "merged:" + manifest.commitSha;
  var cachedMerged = await _idbGet(mergedKey);
  if (cachedMerged) {
    await ICS.db.initDB(cachedMerged);
    return;
  }

  // 1) Load index: check if index SHA matches cached → reuse decrypted JSON;
  //    otherwise fetch + decrypt + cache for next time.
  var cachedIndexSha = null;
  try { cachedIndexSha = localStorage.getItem(_LS + "indexSha"); } catch (e) {}

  var index = null;
  if (manifest.index.sha === cachedIndexSha) {
    index = await _idbGet("index:v2:" + manifest.index.sha);
  }

  if (!index) {
    index = await _fetchAndDecryptIndex(
      owner, repo, manifest.index.sha, password, token,
    );
    await _idbPut("index:v2:" + manifest.index.sha, index);
    try { localStorage.setItem(_LS + "indexSha", manifest.index.sha); } catch (e) {}
  }

  // 2) Pull every shard — skip cache hits, download only changed ones.
  await ICS.db.initEmpty();
  var total = (index.shards || []).length;
  var downloaded = 0;
  for (var i = 0; i < total; i++) {
    var shardMeta = index.shards[i];
    var entry = manifest.shards.find(function (s) { return s.name === shardMeta.name; });
    if (!entry) {
      console.warn("Shard listed in index but missing from tree:", shardMeta.name);
      continue;
    }
    var result = await _loadShard(owner, repo, entry, password, token);
    if (result.downloaded) {
      downloaded++;
      if (progress) progress(downloaded, total, shardMeta.name);
    }
    await ICS.db.attachShard(result.bytes);
  }
  if (progress && downloaded === 0) progress(0, total, "");

  // 3) Cache the merged DB in IndexedDB so next load with the same commit
  //    SHA skips EVERYTHING — no index fetch, no shard iteration, no merge.
  try {
    var merged = ICS.db.exportDB();
    await _idbPut(mergedKey, merged);
  } catch (e) { /* non-critical — silently skip */ }
}

async function _loadFromLegacyBlob(manifest, owner, repo, secrets, token) {
  // Single-file fallback for users still on the pre-shard data branch.
  var encBytes = await ICS.github.fetchBlobBytes(
    owner, repo, manifest.legacy.sha, token,
  );
  var validator = manifest.legacy.compressed
    ? ICS.crypto.isGzip
    : ICS.crypto.isSqlite;
  var fallback = await ICS.crypto.decryptWithFallback(
    encBytes, secrets, validator,
  );
  var bytes = fallback.data;
  if (manifest.legacy.compressed) {
    bytes = await _gunzip(bytes);
  }
  await ICS.db.initDB(bytes);
}

/* ── Alpine app ── */
document.addEventListener("alpine:init", () => {
  Alpine.data("app", () => ({
    view: "loading", error: null, loadingMsg: "",
    agent: null, agentError: "",
    toast: null, toastType: "success",
    courses: [], lectures: [],
    currentCourse: null, currentLecture: null,
    currentPptPages: [],
    detailView: "summary",
    searchQuery: "", searchResults: [],
    searchCourseFilterQuery: "", searchSelectedCourseIds: [],
    searchCourseOpen: false,
    searchPage: 1, searchHasMore: false,
    searchDomains: { summary: true, transcript: true, ocr: true },
    commitSha: null,
    setup: { token: "", stuid: "", uispsw: "" },
    setupError: "", setupTesting: false,
    settingsForm: {}, showSecrets: {},
    exportDialogOpen: false, exportSelection: {}, exportingPdf: false,
    deleteDialogOpen: false, deleteSelection: {}, deletingCourses: false,
    repoOwner: "", repoName: "", dataBranch: "data",
    _history: [],
    /* Subscriptions editor state — three-column layout:
       left (subscribed) | middle (catalog search) | right (single-run).
       The left column persists to GitHub Secret on demand; the right
       column is session-only and cleared after triggering a workflow.
       Columns are driven by SQL queries against the in-memory shard DB
       so we never hold the full 20k-row catalog in JS. */
    allCoursesTerms: [],
    subsTerms: [], subsDepts: [], deptSearchQuery: "",
    subsSearchTitle: "", subsSearchTeacher: "",
    subsTermOpen: false, subsDeptOpen: false,
    subscribedIds: [], singleRunIds: [],
    subsSelLeft: [], subsSelMiddle: [], subsSelRight: [],
    subsFiltered: [], subsFilteredTotal: 0,
    subsLimit: 200,
    _subsSubscribedCache: [], _subsSingleRunCache: [], _subsDeptCache: [],
    _subsFilterTimer: null, _deptFilterTimer: null,
    subsSaving: false, subsError: "",
    subsLoading: false, subsStale: false,
    singleRunTriggering: false,
    singleRunUseOfficial: false,
    /* Per-browser pinned-courses set, lazily synced to localStorage. */
    starred: _loadStarred(),

    async init() {
      this._loadAgent();
      const detected = ICS.github.detectRepo();
      const s = _loadSettings();
      this.repoOwner = s.owner || (detected?.owner ?? "");
      this.repoName = s.repo || (detected?.repo ?? "");
      this.dataBranch = s.branch || "data";
      const creds = _loadCreds();
      if (!creds) { this.view = "setup"; return; }
      await this._loadDB(creds);
    },

    async _loadAgent() {
      try {
        const { makeAgentUI } = await import("./agent-ui.js");
        this.agent = await makeAgentUI(this);
        this.agent.connectMedia();
      } catch (error) {
        console.error(error);
        this.agentError = "无法载入课程问答。请刷新页面后重试。";
      }
    },

    openAgent() { this.navigate("agent"); },

    async _loadDB(creds) {
      this.view = "loading"; this.error = null;
      try {
        this.loadingMsg = "Connecting to GitHub API...";
        var manifest = await ICS.github.fetchShardManifest(
          this.repoOwner, this.repoName, this.dataBranch, creds.token,
        );
        this.commitSha = manifest.commitSha;

        if (manifest.format === "sharded") {
          this.loadingMsg = "Deriving decryption key...";
          var pw = await ICS.crypto.buildPasswordV2(creds);

          this.loadingMsg = "Loading index...";
          var self = this;
          await _loadFromShardManifest(
            manifest, this.repoOwner, this.repoName, pw, creds.token,
            function (i, n, name) {
              if (i === 0) {
                self.loadingMsg = "All " + n + " shards unchanged — instant load.";
              } else {
                self.loadingMsg = "Downloading shard " + i + "/" + n
                  + " (" + name + ")...";
              }
            },
          );
        } else {
          this.loadingMsg = "Downloading + decrypting legacy database...";
          await _loadFromLegacyBlob(
            manifest, this.repoOwner, this.repoName, creds, creds.token,
          );
        }

        this.courses = this._sortCoursesByStar(ICS.db.getCourses());
        this.view = "courses";
      } catch (e) {
        this.error = e.message;
        this.view = "error";
      }
    },

    navigate(view, params) {
      params = params || {};
      this._history.push({ view: this.view, courseId: this.currentCourse?.course_id,
        lectureId: this.currentLecture?.sub_id, detailView: this.detailView });
      this._go(view, params);
    },
    _go(view, params) {
      this.agent?.rememberReading();
      params = params || {};
      this.error = null;
      if (view === "courses") {
        this.courses = this._sortCoursesByStar(ICS.db.getCourses());
      }
      else if (view === "lectures" && params.courseId) {
        this.currentCourse = this.courses.find(x => x.course_id === params.courseId) || { course_id: params.courseId, title: "...", teacher: "" };
        this.lectures = ICS.db.getLectures(params.courseId);
      }
      else if (view === "detail" && params.subId) {
        this.currentLecture = ICS.db.getLecture(params.subId);
        this.currentPptPages = this.currentLecture
          ? ICS.db.getPptPages(this.currentLecture.sub_id)
          : [];
        // Opening from search lands here without a matching course context;
        // load the lecture's own course so prev/next nav + the lectures list
        // (used by _currentLectureIndex) are correct rather than stale/empty.
        if (this.currentLecture) {
          var cid = String(this.currentLecture.course_id);
          if (!this.currentCourse || String(this.currentCourse.course_id) !== cid) {
            this.currentCourse =
              this.courses.find((x) => String(x.course_id) === cid)
              || { course_id: cid,
                   title: this.currentLecture.course_title || "",
                   teacher: this.currentLecture.teacher || "" };
            this.lectures = ICS.db.getLectures(cid);
          }
        }
        this.detailView = params.detailView ?? "summary";
      }
      this.view = view;
      if (view !== "lectures") this.exportDialogOpen = false;
    },
    _sortCoursesByStar(list) {
      // Stable two-key sort: starred first (descending = pinned), then
      // by the existing last_updated DESC the SQL already produced.
      var starred = this.starred;
      return list.slice().sort(function (a, b) {
        var sa = starred.has(String(a.course_id)) ? 0 : 1;
        var sb = starred.has(String(b.course_id)) ? 0 : 1;
        if (sa !== sb) return sa - sb;
        return 0;  // preserve SQL order within each group
      });
    },
    goBack() {
      const p = this._history.pop();
      if (p) this._go(p.view, { courseId: p.courseId, subId: p.lectureId, detailView: p.detailView });
      else this._go("courses");
    },

    openCourse(id) { this.navigate("lectures", { courseId: id }); },
    openLecture(id, detailView) { this.navigate("detail", { subId: id, detailView }); },

    /* Prev/next within the current course's lecture list.  Lectures are
       ordered chronologically (parsed from sub_title; see db.js
       _lectureOrderKey), matching the lectures view, so "prev" is the
       lecture at index-1 and "next" is at index+1. */
    _currentLectureIndex() {
      if (!this.currentLecture || !this.lectures) return -1;
      return this.lectures.findIndex(
        (l) => String(l.sub_id) === String(this.currentLecture.sub_id)
      );
    },
    prevLecture() {
      var i = this._currentLectureIndex();
      return i > 0 ? this.lectures[i - 1] : null;
    },
    nextLecture() {
      var i = this._currentLectureIndex();
      return (i >= 0 && i + 1 < this.lectures.length)
        ? this.lectures[i + 1] : null;
    },
    gotoPrevLecture() {
      var lec = this.prevLecture();
      if (lec) { this._go("detail", { subId: lec.sub_id }); this._scrollToTop(); }
    },
    gotoNextLecture() {
      var lec = this.nextLecture();
      if (lec) { this._go("detail", { subId: lec.sub_id }); this._scrollToTop(); }
    },
    _scrollToTop() {
      var self = this;
      this.$nextTick(function () {
        window.scrollTo(0, 0);
        var el = document.querySelector("main");
        if (el) el.scrollTop = 0;
      });
    },

    /* Star/pin a course.  Per-browser localStorage state; no roundtrip
       to GitHub.  Re-sorts the courses list immediately so the user
       sees the pin take effect without navigating away. */
    isStarred(courseId) {
      return this.starred.has(String(courseId));
    },
    toggleStar(courseId) {
      var cid = String(courseId);
      if (this.starred.has(cid)) this.starred.delete(cid);
      else this.starred.add(cid);
      _saveStarred(this.starred);
      // Reactive refresh — re-sort in place.
      this.courses = this._sortCoursesByStar(this.courses);
    },

    /* Three-state detail viewer.  The button shown to the user always
       advertises the *next* state so the label reads as an action. */
    cycleDetailView() {
      var idx = _DETAIL_VIEW_CYCLE.indexOf(this.detailView);
      if (idx === -1) idx = 0;
      this.detailView = _DETAIL_VIEW_CYCLE[(idx + 1) % _DETAIL_VIEW_CYCLE.length];
    },
    nextDetailViewLabel() {
      var idx = _DETAIL_VIEW_CYCLE.indexOf(this.detailView);
      if (idx === -1) idx = 0;
      var next = _DETAIL_VIEW_CYCLE[(idx + 1) % _DETAIL_VIEW_CYCLE.length];
      return "切换到" + _DETAIL_VIEW_LABEL[next];
    },
    formatPptTimestamp(sec) { return _formatTimestamp(sec); },

    getExportableLectures() {
      return (this.lectures || []).filter((lec) => lec.summary && lec.summary.trim());
    },
    openExportDialog() {
      const list = this.getExportableLectures();
      if (!list.length) { this._toast("No summarized lectures to export", "error"); return; }
      this.exportSelection = {};
      list.forEach((lec) => { this.exportSelection[lec.sub_id] = true; });
      this.exportDialogOpen = true;
    },
    closeExportDialog() {
      if (this.exportingPdf) return;
      this.exportDialogOpen = false;
    },
    isLectureSelected(subId) { return !!this.exportSelection[subId]; },
    toggleLectureSelection(subId, checked) { this.exportSelection[subId] = !!checked; },
    setExportAll(checked) {
      this.getExportableLectures().forEach((lec) => { this.exportSelection[lec.sub_id] = !!checked; });
    },
    isExportAllSelected() {
      const list = this.getExportableLectures();
      return list.length > 0 && list.every((lec) => this.exportSelection[lec.sub_id]);
    },
    selectedExportCount() {
      return this.getExportableLectures().filter((lec) => this.exportSelection[lec.sub_id]).length;
    },
    _buildSelectedMarkdown(selected) {
      var lines = ["# " + (this.currentCourse?.title || "课程摘要"), ""];
      for (var i = 0; i < selected.length; i++) {
        var lec = selected[i];
        lines.push("## " + (lec.sub_title || "Untitled") + (lec.date ? "（" + lec.date + "）" : ""));
        lines.push("");
        if (lec.summary) {
          lines.push(lec.summary);
          lines.push("");
        }
        lines.push("---");
        lines.push("");
      }
      return lines.join("\n");
    },

    downloadSelectedMarkdown() {
      var selected = this.getExportableLectures().filter(
        function (lec) { return this.exportSelection[lec.sub_id]; }, this
      );
      if (!selected.length) {
        this._toast("请至少选择一节课程", "error");
        return;
      }
      var md = this._buildSelectedMarkdown(selected);
      var blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = (this.currentCourse?.title || "course") + ".md";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      this._toast("已下载 " + selected.length + " 节课的 Markdown 文件", "success");
    },

    async exportSelectedToPdf() {
      var selected = this.getExportableLectures().filter(
        function (lec) { return this.exportSelection[lec.sub_id]; }, this
      );
      if (!selected.length) {
        this._toast("请至少选择一节课程", "error");
        return;
      }
      var esc = function (s) {
        return String(s || "").replace(/[&<>"]/g, function (c) {
          return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c];
        });
      };
      var title = this.currentCourse?.title || "课程摘要";
      var teacher = this.currentCourse?.teacher || "";
      var tocItems = [];
      var sectionsHtml = selected.map(function (lec, idx) {
        var lecId = "lec-" + (idx + 1);
        var lecTitle = (lec.sub_title || "Untitled") + (lec.date ? "（" + lec.date + "）" : "");
        tocItems.push({ level: 1, id: lecId, text: (idx + 1) + ". " + lecTitle });

        var tmp = document.createElement("div");
        tmp.innerHTML = ICS.render.renderMarkdown(lec.summary || "");
        var subIdx = 0;
        tmp.querySelectorAll("h1, h2, h3").forEach(function (h) {
          subIdx += 1;
          var hid = lecId + "-h-" + subIdx;
          h.id = hid;
          var lv = h.tagName === "H3" ? 3 : 2;
          tocItems.push({ level: lv, id: hid, text: h.textContent.trim() });
        });
        return '<section class="lecture-section">' +
          '<h1 id="' + lecId + '" class="lecture-title">' + esc(lecTitle) + '</h1>' +
          '<div class="lecture-body">' + tmp.innerHTML + '</div>' +
          '</section>';
      }).join("");

      var tocHtml = tocItems.map(function (item) {
        var cls = item.level === 1 ? "toc-l1" : (item.level === 2 ? "toc-l2" : "toc-l3");
        return '<li class="' + cls + '"><a href="#' + item.id + '">' + esc(item.text) + '</a></li>';
      }).join("");

      var katexTags = Array.from(document.querySelectorAll('link[href*="katex"], script[src*="katex"]'))
        .map(function (el) { return el.outerHTML; }).join("\n");

      var printWin = window.open("", "_blank");
      if (!printWin) {
        this._toast("浏览器拦截了弹窗，请允许本站弹出窗口后重试", "error");
        return;
      }
      printWin.document.open();
      printWin.document.write(
        '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">' +
        '<title>' + esc(title) + '</title>' +
        katexTags +
        '<style>' +
        'body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;color:#1f2937;line-height:1.7;max-width:820px;margin:0 auto;padding:28px 36px;}' +
        '.cover{border-bottom:2px solid #111827;padding-bottom:14px;margin-bottom:24px;}' +
        '.cover h1{margin:0;font-size:26px;color:#111827;}' +
        '.cover p{margin:6px 0 0;color:#6b7280;font-size:14px;}' +
        '.toc{background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:16px 22px;margin-bottom:28px;page-break-after:always;}' +
        '.toc h2{margin:0 0 10px;font-size:18px;color:#111827;}' +
        '.toc ul{list-style:none;padding:0;margin:0;}' +
        '.toc a{color:#1f2937;text-decoration:none;} .toc a:hover{text-decoration:underline;}' +
        '.toc-l1{font-weight:600;margin-top:8px;font-size:14px;}' +
        '.toc-l2{padding-left:18px;font-size:13px;color:#374151;margin-top:3px;}' +
        '.toc-l3{padding-left:36px;font-size:12px;color:#6b7280;margin-top:2px;}' +
        '.lecture-section{page-break-after:always;} .lecture-section:last-child{page-break-after:auto;}' +
        '.lecture-title{font-size:21px;border-bottom:1px solid #d1d5db;padding-bottom:6px;margin:0 0 14px;color:#111827;}' +
        '.lecture-body h1,.lecture-body h2{font-size:17px;margin-top:18px;color:#111827;}' +
        '.lecture-body h3{font-size:15px;margin-top:14px;color:#1f2937;}' +
        '.lecture-body pre{background:#f3f4f6;padding:10px 12px;border-radius:6px;overflow-x:auto;font-size:12px;}' +
        '.lecture-body code{background:#f3f4f6;padding:1px 4px;border-radius:4px;font-size:90%;}' +
        '.lecture-body blockquote{border-left:3px solid #93c5fd;margin:10px 0;padding:4px 12px;color:#4b5563;background:#eff6ff;}' +
        '.lecture-body table{border-collapse:collapse;width:100%;margin:12px 0;font-size:13px;}' +
        '.lecture-body th,.lecture-body td{border:1px solid #d1d5db;padding:6px 8px;text-align:left;}' +
        '@media print{body{padding:0;max-width:none;} .toc{background:#fff;}}' +
        '</style></head><body>' +
        '<div class="cover"><h1>' + esc(title) + '</h1>' +
        '<p>' + (teacher ? esc(teacher) + ' · ' : '') + '共 ' + selected.length + ' 节课次</p></div>' +
        '<nav class="toc"><h2>目录 (Table of Contents)</h2><ul>' + tocHtml + '</ul></nav>' +
        sectionsHtml +
        '<script>window.addEventListener("load",function(){' +
        'if(window.renderMathInElement){try{window.renderMathInElement(document.body,{delimiters:[{left:"$$",right:"$$",display:true},{left:"$",right:"$",display:false}]});}catch(e){}}' +
        'setTimeout(function(){window.print();},400);' +
        '});</script></body></html>'
      );
      printWin.document.close();
      this.exportDialogOpen = false;
    },

    async exportSelectedToClipboard() {
      // Client-side markdown export: concatenate transcript + summary
      // for selected lectures and copy to clipboard.  No server needed.
      var selected = this.getExportableLectures().filter(
        function (lec) { return this.exportSelection[lec.sub_id]; }, this
      );
      if (!selected.length) {
        this._toast("请至少选择一节课程", "error");
        return;
      }
      var lines = [
        "# " + (this.currentCourse?.title || "课程摘要"),
        "",
      ];
      for (var i = 0; i < selected.length; i++) {
        var lec = selected[i];
        lines.push("## " + (lec.sub_title || "Untitled") + "（" + (lec.date || "") + "）");
        lines.push("");
        if (lec.summary) {
          lines.push("### 摘要");
          lines.push("");
          lines.push(lec.summary);
          lines.push("");
        }
        lines.push("---");
        lines.push("");
      }
      try {
        await navigator.clipboard.writeText(lines.join("\n"));
        this._toast(
          "已复制 " + selected.length + " 节课的 Markdown 到剪贴板",
          "success"
        );
      } catch (e) {
        this._toast("复制失败：" + (e?.message || "unknown"), "error");
      }
    },

    getDeletableLectures() {
      return (this.lectures || []).filter((lec) => lec.state === "ready");
    },
    openDeleteDialog() {
      const list = this.getDeletableLectures();
      if (!list.length) { this._toast("没有可删除的课次", "error"); return; }
      this.deleteSelection = {};
      list.forEach((lec) => { this.deleteSelection[lec.sub_id] = false; });
      this.deleteDialogOpen = true;
    },
    closeDeleteDialog() {
      if (this.deletingCourses) return;
      this.deleteDialogOpen = false;
    },
    toggleDeleteLecture(subId, checked) { this.deleteSelection[subId] = !!checked; },
    setDeleteAll(checked) {
      this.getDeletableLectures().forEach((lec) => { this.deleteSelection[lec.sub_id] = !!checked; });
    },
    isDeleteAllSelected() {
      const list = this.getDeletableLectures();
      return list.length > 0 && list.every((lec) => this.deleteSelection[lec.sub_id]);
    },
    selectedDeleteCount() {
      return this.getDeletableLectures().filter((lec) => this.deleteSelection[lec.sub_id]).length;
    },
    async confirmDelete() {
      if (this.deletingCourses) return;
      const selected = this.getDeletableLectures().filter(
        (lec) => this.deleteSelection[lec.sub_id]
      );
      if (!selected.length) {
        this._toast("请至少选择一节课程", "error");
        return;
      }
      const creds = _loadCreds();
      if (!creds?.token) {
        this._toast("未登录或 PAT 缺失", "error");
        return;
      }
      this.deletingCourses = true;
      try {
        var currentCid = this.currentCourse ? String(this.currentCourse.course_id) : null;
        var selectedSubIds = selected.map(function (l) { return String(l.sub_id); });

        await ICS.github.triggerDeleteWorkflow(
          this.repoOwner, this.repoName, "main", creds.token,
          [currentCid], selectedSubIds,
        );
        this.deleteDialogOpen = false;
        this._toast("已触发删除 workflow，数据将在几分钟内从远端清除", "success");
        setTimeout(() => { this._go("courses"); }, 1500);
      } catch (e) {
        this._toast(e?.message || "删除失败", "error");
      } finally {
        this.deletingCourses = false;
      }
    },

    _searchTimeout: null,
    get searchCourseLabel() {
      if (!this.searchSelectedCourseIds.length) return "全部课程";
      return "已选" + this.searchSelectedCourseIds.length + "门";
    },
    get searchCourseOptionsFiltered() {
      var q = (this.searchCourseFilterQuery || "").trim().toLowerCase();
      var list = this.courses || [];
      if (!q) return list;
      return list.filter(function (c) {
        var title = String(c?.title || "").toLowerCase();
        var teacher = String(c?.teacher || "").toLowerCase();
        var cid = String(c?.course_id || "").toLowerCase();
        return title.indexOf(q) !== -1 || teacher.indexOf(q) !== -1 || cid.indexOf(q) !== -1;
      });
    },
    toggleSearchCourse(courseId, checked) {
      var cid = String(courseId);
      var s = new Set(this.searchSelectedCourseIds.map(String));
      if (checked) s.add(cid); else s.delete(cid);
      this.searchSelectedCourseIds = Array.from(s);
      this.doSearch();
    },
    doSearch() {
      clearTimeout(this._searchTimeout);
      this._searchTimeout = setTimeout(() => {
        this._loadSearchResults(1);
      }, 300);
    },
    _loadSearchResults(page) {
      if (!this.searchQuery.trim()) {
        this.searchResults = [];
        this.searchHasMore = false;
        this.searchPage = 1;
        return;
      }
      var result = ICS.db.searchSummaries(
        this.searchQuery, this.searchSelectedCourseIds,
        page, 50, this.searchDomains,
      );
      if (page <= 1) {
        this.searchResults = result.results;
      } else {
        [].push.apply(this.searchResults, result.results);
      }
      this.searchPage = result.page;
      this.searchHasMore = result.hasMore;
    },
    loadMore() {
      this._loadSearchResults(this.searchPage + 1);
    },
    toggleSearchDomain(domain) {
      this.searchDomains = Object.assign({}, this.searchDomains);
      this.searchDomains[domain] = !this.searchDomains[domain];
      this.doSearch();
    },

    async refresh() {
      const c = _loadCreds();
      if (c) { await this._loadDB(c); this._toast("Refreshed", "success"); }
    },

    async testAndSave() {
      this.setupTesting = true; this.setupError = "";
      try {
        var manifest = await ICS.github.fetchShardManifest(
          this.repoOwner, this.repoName, this.dataBranch, this.setup.token,
        );
        if (manifest.format === "sharded") {
          // Probe the index decryption to validate creds before we save.
          var pw = await ICS.crypto.buildPasswordV2(this.setup);
          var indexEnc = await ICS.github.fetchBlobBytes(
            this.repoOwner, this.repoName, manifest.index.sha, this.setup.token,
          );
          var indexPt = await ICS.crypto.decrypt(
            indexEnc, pw, ICS.crypto.NEW_ITERATIONS,
          );
          if (!ICS.crypto.isJsonObj(indexPt)) {
            throw new Error("凭据验证失败：索引解密结果不像 JSON。");
          }
        } else {
          var encBytes = await ICS.github.fetchBlobBytes(
            this.repoOwner, this.repoName, manifest.legacy.sha, this.setup.token,
          );
          var legacyValidator = manifest.legacy.compressed
            ? ICS.crypto.isGzip
            : ICS.crypto.isSqlite;
          await ICS.crypto.decryptWithFallback(
            encBytes, this.setup, legacyValidator,
          );
        }
        _saveCreds({ ...this.setup });
        _saveSettings({ owner: this.repoOwner, repo: this.repoName, branch: this.dataBranch });
        this.commitSha = manifest.commitSha;
        await this._loadDB({ ...this.setup });
      } catch (e) { this.setupError = e.message; }
      finally { this.setupTesting = false; }
    },

    openSettings() {
      this.agent?.openSettings();
      this.settingsForm = { ...(_loadCreds() || {}) };
      this.showSecrets = {};
      this.navigate("settings");
    },
    async saveSettingsAndReload() {
      _saveCreds({ ...this.settingsForm });
      _saveSettings({ owner: this.repoOwner, repo: this.repoName, branch: this.dataBranch });
      this._toast("Saved. Reloading...", "success");
      const c = _loadCreds();
      if (c) await this._loadDB(c);
    },
    clearAllData() {
      if (!confirm("Clear all saved credentials?")) return;
      this.agent?.clearCredentials();
      localStorage.removeItem(_LS + "creds");
      localStorage.removeItem(_LS + "settings");
      localStorage.removeItem(_LS + "lastSubscribed");
      for (var i = localStorage.length - 1; i >= 0; i--) {
        var key = localStorage.key(i);
        if (key && key.startsWith(_LS + "lastSubscribed:")) localStorage.removeItem(key);
      }
      // Close the cached connection before deleting — Chrome/Firefox block
      // deleteDatabase indefinitely while any handle is still open.
      if (_idbPromise) {
        _idbPromise.then(function(db) { try { db.close(); } catch (e) {} });
        _idbPromise = null;
      }
      indexedDB.deleteDatabase(_idbName);
      this.view = "setup";
      this.setup = { token: "", stuid: "", uispsw: "" };
    },

    // ── Subscriptions editor (three-column) ──────────────────────────
    _subscriptionCacheKey() {
      return _LS + "lastSubscribed:" + this.repoOwner.toLowerCase()
        + "/" + this.repoName.toLowerCase();
    },
    async openSubscriptions() {
      try {
        this._go("subscriptions");
      } catch (e) {
        console.error("_go failed:", e);
        return;
      }

      this.allCoursesTerms = ICS.db.getAllCoursesTerms();
      this.subsTerms = [];
      this.subsDepts = [];
      this.deptSearchQuery = "";
      this.subsSearchTitle = "";
      this.subsSearchTeacher = "";
      this.subsTermOpen = false;
      this.subsDeptOpen = false;
      this.subsFiltered = [];
      this.subsFilteredTotal = 0;
      this.singleRunIds = [];
      this.subsSelLeft = [];
      this.subsSelMiddle = [];
      this.subsSelRight = [];
      this._subsSubscribedCache = [];
      this._subsSingleRunCache = [];
      this._subsDeptCache = [];
      this.subsError = "";
      this.subsLoading = true;
      this.subsStale = false;
      this.subscribedIds = [];
      try {
        var cached = null;
        try { cached = JSON.parse(localStorage.getItem(this._subscriptionCacheKey()) || "null"); } catch {}
        var idSet = new Set(cached && Array.isArray(cached.ids) ? cached.ids.map(String) : []);
        // 自动识别未完结课程：课次标题或日期中存在 >= 今天的课次，自动加入跟踪
        var today = new Date().toISOString().slice(0, 10);
        var localCourses = ICS.db.getCourses() || [];
        localCourses.forEach(function (c) {
          var lecs = ICS.db.getLectures(c.course_id) || [];
          var hasUpcoming = lecs.some(function (l) {
            var m = String(l.sub_title || l.date || "").match(/\d{4}-\d{2}-\d{2}/);
            return m && m[0] >= today;
          });
          if (hasUpcoming) idSet.add(String(c.course_id));
        });
        this.subscribedIds = Array.from(idSet);
        localStorage.setItem(this._subscriptionCacheKey(), JSON.stringify({
          ids: this.subscribedIds, updatedAt: new Date().toISOString(),
        }));
      } catch (e) {
        this.subsError = e?.message || "无法读取本地跟踪列表";
      } finally {
        this.subsLoading = false;
      }
      this._refreshSubscribedCache();
      this._refreshSingleRunCache();
      this._refreshDeptCache();
      this.rebuildSubsFiltered();
    },
    // ── Cache refreshers (called explicitly when underlying IDs change) ─
    _refreshSubscribedCache() {
      this._subsSubscribedCache = ICS.db.getCoursesByIds(this.subscribedIds);
    },
    _refreshSingleRunCache() {
      this._subsSingleRunCache = ICS.db.getCoursesByIds(this.singleRunIds);
    },
    _refreshDeptCache() {
      this._subsDeptCache = ICS.db.getAllCoursesDepts(
        this.subsTerms, this.deptSearchQuery,
      );
    },
    // ── Term badge color (cyclic palette for the search results) ─────
    _TERM_COLORS: [
      "bg-blue-100 text-blue-700",
      "bg-emerald-100 text-emerald-700",
      "bg-purple-100 text-purple-700",
      "bg-amber-100 text-amber-700",
      "bg-rose-100 text-rose-700",
      "bg-cyan-100 text-cyan-700",
      "bg-orange-100 text-orange-700",
    ],
    termBadgeClass(term) {
      var idx = 0;
      for (var i = 0; i < term.length; i++) idx = (idx * 31 + term.charCodeAt(i)) | 0;
      return this._TERM_COLORS[Math.abs(idx) % this._TERM_COLORS.length];
    },
    // ── Column data (plain arrays kept in sync by cache refreshers) ─
    get subscribedCourses() { return this._subsSubscribedCache; },
    get singleRunCourses() { return this._subsSingleRunCache; },
    // ── Dropdown labels ─────────────────────────────────────────────
    get subsTermLabel() {
      if (!this.subsTerms.length) return '全部学期';
      return this.subsTerms.length + '个学期';
    },
    get subsDeptLabel() {
      if (!this.subsDepts.length) return '全部院系';
      return this.subsDepts.length + '个院系';
    },
    get subsDeptFiltered() { return this._subsDeptCache; },
    onDeptSearchInput() {
      // Debounced — typing in the dept search box requeries distinct depts
      // from sqlite filtered by term + substring.
      var self = this;
      clearTimeout(this._deptFilterTimer);
      this._deptFilterTimer = setTimeout(function () {
        self._refreshDeptCache();
      }, 150);
    },
    // ── Toggle multi-select ─────────────────────────────────────────
    toggleSubsTerm(term, checked) {
      var s = new Set(this.subsTerms);
      if (checked) s.add(term); else s.delete(term);
      this.subsTerms = Array.from(s);
      // Term change invalidates both the dept dropdown (term-narrowed)
      // and the middle column (different rows match).
      this._refreshDeptCache();
      this.rebuildSubsFiltered();
    },
    toggleSubsDept(dept, checked) {
      var s = new Set(this.subsDepts);
      if (checked) s.add(dept); else s.delete(dept);
      this.subsDepts = Array.from(s);
      this.rebuildSubsFiltered();
    },
    // ── Filter middle column (debounced SQL query) ───────────────────
    rebuildSubsFiltered() {
      var self = this;
      clearTimeout(this._subsFilterTimer);
      this._subsFilterTimer = setTimeout(function () {
        var filters = {
          terms: self.subsTerms,
          depts: self.subsDepts,
          title: self.subsSearchTitle,
          teacher: self.subsSearchTeacher,
        };
        self.subsFiltered = ICS.db.searchAllCourses(filters, self.subsLimit);
        self.subsFilteredTotal = ICS.db.countAllCourses(filters);
      }, 150);
    },
    // ── Per-column multi-select ──────────────────────────────────────
    _toggleSel(arr, id, checked) {
      var cid = String(id);
      var s = new Set(arr.map(String));
      if (checked) s.add(cid); else s.delete(cid);
      return Array.from(s);
    },
    toggleSelLeft(id, checked) {
      this.subsSelLeft = this._toggleSel(this.subsSelLeft, id, checked);
    },
    toggleSelMiddle(id, checked) {
      this.subsSelMiddle = this._toggleSel(this.subsSelMiddle, id, checked);
    },
    toggleSelRight(id, checked) {
      this.subsSelRight = this._toggleSel(this.subsSelRight, id, checked);
    },
    // ── Triangle-arrow operations ────────────────────────────────────
    moveToSubscribed() {
      if (this.subsLoading || this.subsStale || this.subsSaving) return;
      var target = new Set(this.subscribedIds.map(String));
      var selected = this.subsSelMiddle;
      for (var i = 0; i < selected.length; i++) target.add(selected[i]);
      this.subscribedIds = Array.from(target);
      this.subsSelMiddle = [];
      this._refreshSubscribedCache();
    },
    moveFromSubscribed() {
      if (this.subsLoading || this.subsStale || this.subsSaving) return;
      var target = new Set(this.subscribedIds.map(String));
      var selected = this.subsSelLeft;
      for (var i = 0; i < selected.length; i++) target.delete(selected[i]);
      this.subscribedIds = Array.from(target);
      this.subsSelLeft = [];
      this._refreshSubscribedCache();
    },
    moveToSingleRun() {
      var target = new Set(this.singleRunIds.map(String));
      var selected = this.subsSelMiddle;
      for (var i = 0; i < selected.length; i++) target.add(selected[i]);
      this.singleRunIds = Array.from(target);
      this.subsSelMiddle = [];
      this._refreshSingleRunCache();
    },
    moveFromSingleRun() {
      var target = new Set(this.singleRunIds.map(String));
      var selected = this.subsSelRight;
      for (var i = 0; i < selected.length; i++) target.delete(selected[i]);
      this.singleRunIds = Array.from(target);
      this.subsSelRight = [];
      this._refreshSingleRunCache();
    },
    // ── Save left column to GitHub Secret ────────────────────────────
    async saveSubscriptions() {
      if (this.subsSaving || this.subsLoading || this.subsStale) return;
      var creds = _loadCreds();
      if (!creds?.token) {
        this.subsError = "未登录或 PAT 缺失。";
        return;
      }
      if (!this.repoOwner || !this.repoName) {
        this.subsError = "Repo owner/name 未设置，请到 Settings 配置。";
        return;
      }
      this.subsSaving = true;
      this.subsError = "";
      var savedIds = this.subscribedIds.slice();
      try {
        localStorage.setItem(this._subscriptionCacheKey(), JSON.stringify({
          ids: savedIds, updatedAt: new Date().toISOString(),
        }));
        this._toast("已保存 " + savedIds.length + " 门课到本地跟踪列表", "success");
      } catch (e) {
        this.subsError = e?.message || "本地保存失败";
      } finally {
        this.subsSaving = false;
      }
    },
    // ── Single-run (right column) ────────────────────────────────────
    async runSingleRunWorkflow() {
      if (this.singleRunTriggering) return;
      if (!this.singleRunIds.length) {
        this._toast("单次运行列表为空", "error");
        return;
      }
      var creds = _loadCreds();
      if (!creds?.token) {
        this.subsError = "未登录或 PAT 缺失。";
        return;
      }
      this.singleRunTriggering = true;
      this.subsError = "";
      try {
        // Fire single_run.yml directly with course_ids as input. This
        // keeps the persisted COURSE_IDS secret (used by daily check)
        // untouched, and uses the dedicated single-run workflow rather
        // than overloading the scheduled check workflow.
        await ICS.github.triggerSingleRunWorkflow(
          this.repoOwner, this.repoName, "main", creds.token,
          this.singleRunIds, this.singleRunUseOfficial,
        );
        this._toast(
          "已触发单次运行，处理 " + this.singleRunIds.length + " 门课。请到 Actions 查看进度",
          "success",
        );
        // Clear the basket
        this.singleRunIds = [];
        this.subsSelRight = [];
        this._refreshSingleRunCache();
      } catch (e) {
        this.subsError = e?.message || "触发失败";
      } finally {
        this.singleRunTriggering = false;
      }
    },

    async retryLecture(lec) {
      if (!this.currentCourse || !lec?.sub_id) return;
      var creds = _loadCreds();
      if (!creds?.token) {
        this._toast("未登录或 PAT 缺失", "error");
        return;
      }
      try {
        await ICS.github.triggerSingleRunWorkflow(
          this.repoOwner, this.repoName, "main", creds.token,
          [this.currentCourse.course_id], false, [lec.sub_id],
        );
        this._toast("已触发单节重试：" + (lec.sub_title || lec.sub_id), "success");
      } catch (e) {
        this._toast(e?.message || "单节重试触发失败", "error");
      }
    },

    _toast(msg, type) {
      this.toast = msg; this.toastType = type || "success";
      setTimeout(() => { this.toast = null; }, 3000);
    },

    // Template helpers
    renderMd(s) { return ICS.render.renderMarkdown(s); },
    activateKaTeX(el) { ICS.render.activateKaTeX(el); },
    snippet(s, n) { return ICS.render.plainSnippet(s, n); },
    highlight(text, q) { return _highlightSnippet(text, q); },
    relTime(s) { return _relativeTime(s); },
  }));
});
