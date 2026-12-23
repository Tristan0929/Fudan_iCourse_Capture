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

// Fingerprint of the frontend DB schema (djb2 over schema.js's SCHEMA_SQL).
// The merged-DB cache embeds a built sqlite DB, so when the schema gains a
// column (e.g. transcript_source) a cache built with the OLD schema would be
// reloaded as-is and every query on the new column throws "no such column".
// Keying the merged cache by this fingerprint auto-invalidates it on ANY
// schema change — no manual version bump — forcing a rebuild from shards,
// which DO apply the current schema. Shard/index caches are raw data (not
// schema-bearing) so they stay keyed by git sha.
function _schemaFingerprint() {
  var s = (window.ICS && ICS.schema && ICS.schema.SCHEMA_SQL) || "";
  var h = 5381;
  for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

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

// Backend times (datetime.now().isoformat() on the GitHub Actions runner) are
// UTC but written WITHOUT a 'Z', so new Date(str) misreads them as the viewer's
// local time — a Beijing user then sees "ago" inflated by 8h. Treat a
// timezone-less string as UTC. Client-generated times already carry 'Z'.
function _parseServerTime(iso) {
  var s = String(iso || "");
  if (!/[zZ]|[+-]\d\d:?\d\d$/.test(s)) s = s.replace(" ", "T") + "Z";
  return new Date(s);
}

function _relativeTime(iso) {
  if (!iso) return "";
  const t = _parseServerTime(iso).getTime();
  if (isNaN(t)) return "";
  const d = Date.now() - t;
  const m = Math.floor(d / 60000);
  if (m < 1) return "just now";
  if (m < 60) return m + "m ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  const days = Math.floor(h / 24);
  if (days < 30) return days + "d ago";
  return _parseServerTime(iso).toLocaleDateString();
}

/* Escape HTML special chars so lecture/summary/transcript content can't
   inject markup when the result is bound via x-html.  The search-result
   snippet below is the one render path that does NOT go through
   DOMPurify, so it must escape here itself. */
function _escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
  });
}

function _highlightSnippet(text, query, radius) {
  radius = radius || 60;
  if (!text || !query) return "";
  const plain = ICS.render.plainSnippet(text, 99999);
  const idx = plain.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return _escapeHtml(plain.slice(0, 120)) + "...";
  const s = Math.max(0, idx - radius);
  const e = Math.min(plain.length, idx + query.length + radius);
  let snip = (s > 0 ? "..." : "") + plain.slice(s, e) + (e < plain.length ? "..." : "");
  // Escape the snippet FIRST, then highlight the (likewise-escaped) query
  // match.  Escaping both sides keeps the match correct while making it
  // impossible for content to smuggle a tag into the x-html binding.
  const safeSnip = _escapeHtml(snip);
  const safeQuery = _escapeHtml(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp("(" + safeQuery + ")", "gi");
  return safeSnip.replace(re, "<mark>$1</mark>");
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
  // 0) Check if the full merged DB is already cached for this commit SHA
  //    AND this schema fingerprint.  If the data branch hasn't moved and the
  //    schema is unchanged, we can skip ALL shard loading.  Including the
  //    fingerprint means a schema change (new column) discards the stale
  //    merged DB instead of loading one that lacks the column.
  var mergedKey = "merged:" + _schemaFingerprint() + ":" + manifest.commitSha;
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
    exportDialogOpen: false, exportSelection: {}, exportingPdf: false, pdfPattern: "dots",
    pdfOrient: "portrait", pdfSplit: "7:3", pdfFontSize: 10.5, pdfLineHeight: 1.5,
    exportOptSummary: true, exportOptTranscript: false, exportOptPpt: false,
    exportModeSeparate: true, exportModeCombined: true, exportingZip: false,
    lectureExportOpen: false,
    batchExportOpen: false, batchExportSelection: {}, batchExporting: false,
    batchOptSummary: true, batchOptTranscript: false, batchOptPpt: false,
    autoTrackEnabled: false, autoTrackTime: "21:15", autoTrackBusy: false, autoTrackStatus: "",
    testApiBusy: false, testApiStatus: "", testApiUrl: "",
    testEmailBusy: false, testEmailStatus: "", testEmailUrl: "",
    deleteDialogOpen: false, deleteSelection: {}, deletingCourses: false,
    trashList: [], trashSha: null, trashedIds: {}, trashBusy: false,
    // Floating outline/nav panel (context-aware; resizable, collapsible, draggable)
    fp: { open: true, collapsed: false, x: 20, y: 120, w: 280, h: 400 },
    titleMap: {}, titleBusy: {}, titleSha: null,   // AI lecture titles (sub_id -> {title,...})
    _fpBodyScroll: 0,   // remembered outline-panel scroll (restored on return)
    _coursesScroll: 0,  // remembered course-list scroll (restored on return)
    // Client-side on-demand re-summary (flash) — never overwrites the original;
    // the detail view can toggle between 原版 and the regenerated version.
    resummary: { level: "standard", busy: false, show: false },
    _resummaryCache: {},   // sub_id -> { text, model, level, at }  (legacy, migrated into sumver)
    // Summary version history (per sub_id, localStorage): keep every version
    // (the server/backend summary captured on view + client re-summaries),
    // switch between them, delete the worse ones into a 15-day recycle bin.
    sumver: { list: [], trash: [], selectedId: null, showTrash: false, showPanel: false, loaded: null },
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
    singleRunMinorLang: false,
    /* Per-browser pinned-courses set, lazily synced to localStorage. */
    starred: _loadStarred(),

    async init() {
      this._loadAgent();
      this._loadPdfPrefs();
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

        this.courses = this._sortCoursesByStar(this._applyCourseTouch(ICS.db.getCourses()));
        this.view = "courses";
        this.loadTrash();   // fire-and-forget; hides trashed courses once loaded
        this.loadTitles();  // fire-and-forget; AI titles for the outline panel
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
      var prevView = this.view;
      // Save the outline panel's scroll when leaving the lectures list, so we
      // can restore it when the user comes back from a lecture.
      if (prevView === "lectures" && this.$refs && this.$refs.fpBody) {
        this._fpBodyScroll = this.$refs.fpBody.scrollTop;
      }
      // Remember the course-list scroll when leaving it (window-scrolled view)
      // so returning lands exactly where the user opened a course from.
      if (prevView === "courses") {
        this._coursesScroll = window.scrollY || window.pageYOffset
          || (document.querySelector("main") || {}).scrollTop || 0;
      }
      if (view === "courses") {
        // Only a deliberate "courses" visit refreshes the course list.
        this.courses = this._sortCoursesByStar(ICS.db.getCourses());
        // Restore the saved scroll after the list re-renders (0 on first load).
        var _cy = this._coursesScroll || 0;
        this.$nextTick(function () {
          window.scrollTo(0, _cy);
          var _m = document.querySelector("main");
          if (_m) _m.scrollTop = _cy;
        });
      }
      else if (view === "lectures" && params.courseId) {
        var sameCourse = this.currentCourse
          && String(this.currentCourse.course_id) === String(params.courseId)
          && this.lectures && this.lectures.length;
        if (!sameCourse) {
          this.currentCourse = this.courses.find(x => x.course_id === params.courseId) || { course_id: params.courseId, title: "...", teacher: "" };
          this.lectures = ICS.db.getLectures(params.courseId);
        } else {
          // Returning to a course we're already viewing — don't refetch
          // (that would rebuild the list and reset the panel); just put the
          // outline panel's scroll back where it was.
          var _self = this, _top = this._fpBodyScroll || 0;
          this.$nextTick(function () { if (_self.$refs.fpBody) _self.$refs.fpBody.scrollTop = _top; });
        }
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
        // Load this lecture's summary versions (captures the current server
        // summary, restores saved versions, prunes expired trash).
        this.resummary.show = false;
        if (this.currentLecture) this._loadSumver(String(this.currentLecture.sub_id));
      }
      this.view = view;
      if (view !== "lectures") this.exportDialogOpen = false;
    },
    _sortCoursesByStar(list) {
      // Two-key sort: starred first (pinned), then last_updated DESC. We sort by
      // last_updated here (not just the SQL order) so a client re-summary that
      // bumps a course's time actually floats it to the top. Timezone-less
      // backend times are read as UTC; null/invalid sort last.
      var starred = this.starred;
      function ts(c) {
        var t = _parseServerTime(c && c.last_updated).getTime();
        return isNaN(t) ? -Infinity : t;
      }
      return list.slice().sort(function (a, b) {
        var sa = starred.has(String(a.course_id)) ? 0 : 1;
        var sb = starred.has(String(b.course_id)) ? 0 : 1;
        if (sa !== sb) return sa - sb;
        return ts(b) - ts(a);  // newer first within each group
      });
    },
    // A frontend 重新整理 (client re-summary) is a real update but never touches
    // the DB's processed_at, so the card's "ago" wouldn't move. Record the moment
    // in localStorage and fold it into last_updated so the bump survives reloads
    // and floats the course up — mirroring how the client version lives in
    // localStorage too. (check / single_run / backend resummarize already bump
    // processed_at, so they need nothing here.)
    _COURSE_TOUCH_KEY: "ics_course_touched",
    _loadCourseTouch() {
      try { return JSON.parse(localStorage.getItem(this._COURSE_TOUCH_KEY) || "{}") || {}; }
      catch (e) { return {}; }
    },
    _applyCourseTouch(list) {
      var touch = this._loadCourseTouch();
      (list || []).forEach(function (c) {
        var t = touch[String(c.course_id)];
        if (!t) return;
        var cur = _parseServerTime(c.last_updated).getTime();
        var tt = _parseServerTime(t).getTime();
        if (isNaN(cur) || (!isNaN(tt) && tt > cur)) c.last_updated = t;
      });
      return list;
    },
    _touchCourse(courseId) {
      if (!courseId) return;
      var id = String(courseId);
      var nowIso = new Date().toISOString();
      var touch = this._loadCourseTouch();
      touch[id] = nowIso;
      try { localStorage.setItem(this._COURSE_TOUCH_KEY, JSON.stringify(touch)); } catch (e) {}
      // Reflect it immediately in the loaded list + current course, then re-sort.
      (this.courses || []).forEach(function (c) {
        if (String(c.course_id) === id) c.last_updated = nowIso;
      });
      if (this.currentCourse && String(this.currentCourse.course_id) === id) {
        this.currentCourse.last_updated = nowIso;
      }
      this.courses = this._sortCoursesByStar(this.courses || []);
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
      return (this.lectures || []).filter((lec) =>
        (lec.summary && lec.summary.trim()) || lec.has_transcript || lec.has_ocr);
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
      var lines = ["# " + this._courseLabel(), ""];
      for (var i = 0; i < selected.length; i++) {
        var lec = selected[i];
        lines.push("## " + this._lectureDateLabel(lec));
        lines.push("");
        if (lec.summary) {
          lines.push(this._mathToDollar(lec.summary));
          lines.push("");
        }
        lines.push("---");
        lines.push("");
      }
      return lines.join("\n");
    },

    downloadSelectedMarkdown() {
      var selected = this.getExportableLectures().filter(
        function (lec) { return this.exportSelection[lec.sub_id] && lec.summary && lec.summary.trim(); }, this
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
      a.download = this._safeName(this._courseLabel()) + ".md";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      this._toast("已下载 " + selected.length + " 节课的 Markdown 文件", "success");
    },

    // ── ZIP export: summary(.md) / transcript(.txt) / ppt-ocr(.txt) ──────
    _safeName(s) {
      return String(s || "").replace(/[\/\\:*?"<>|\n\r\t]+/g, "_")
        .replace(/\s+/g, " ").trim().slice(0, 120) || "untitled";
    },
    // ── Unified export labelling ─────────────────────────────────────────
    // A course is always named "课程名 - 教授" (falls back to the title alone
    // when no teacher). A lecture is named by its class date alone — no
    // "第 x-y 节", and no duplicated date — falling back to sub_title / sub_id
    // only when the date is missing. Every export path (md / clipboard / zip /
    // pdf) routes its headings and file names through these two helpers.
    _courseLabel(course) {
      var c = course || this.currentCourse || {};
      var title = String(c.title || "课程摘要").trim();
      var teacher = String(c.teacher || "").trim();
      return teacher ? (title + " - " + teacher) : title;
    },
    _lectureDateLabel(lec) {
      return String((lec && (lec.date || lec.sub_title || lec.sub_id)) || "Untitled");
    },
    _lectureBase(lec) {
      return this._safeName(this._lectureDateLabel(lec));
    },
    _lectureHeading(lec) {
      return this._lectureDateLabel(lec);
    },
    // LaTeX delimiter conversion for Markdown that LEAVES the app. The in-app
    // web/PDF renderer understands \[ \] (display) and \( \) (inline) — see
    // render.js — but Obsidian and most Markdown editors only render $$ $$ / $ $.
    // Convert on copy/export so pasted notes render; $$ $$ is left untouched, and
    // the on-screen rendering keeps using \[ \] unchanged.
    _mathToDollar(md) {
      if (!md) return md;
      return String(md)
        .replace(/\\\[\s*([\s\S]*?)\s*\\\]/g, function (_m, inner) { return "$$" + inner + "$$"; })
        .replace(/\\\(\s*([\s\S]*?)\s*\\\)/g, function (_m, inner) { return "$" + inner + "$"; });
    },
    _summaryMdFor(lec) {
      var sm = this._summaryTextFor(lec);
      if (!sm || !sm.trim()) return null;
      // Level-2 date heading: a per-lecture file carries no course H1, so when
      // the combined 00_ file prepends "# 课程 - 教授" the dates sit under it as
      // H2, and a standalone 01_ note nests cleanly when pasted into Obsidian.
      return "## " + this._lectureHeading(lec) + "\n\n" + this._mathToDollar(sm.trim()) + "\n";
    },
    _transcriptTxtFor(lec) {
      var full = ICS.db.getLecture(lec.sub_id);
      var t = full && full.transcript ? String(full.transcript).trim() : "";
      if (!t) return null;
      var head = this._lectureHeading(lec);
      return head + "\n" + "=".repeat(24) + "\n\n" + t + "\n";
    },
    _pptTxtFor(lec) {
      var pages = ICS.db.getPptPages(lec.sub_id) || [];
      if (!pages.length) return null;
      var parts = [this._lectureHeading(lec) + "\n" + "=".repeat(24) + "\n"];
      for (var i = 0; i < pages.length; i++) {
        var p = pages[i];
        var ts = this.formatPptTimestamp(p.created_sec || 0);
        parts.push("----- 第 " + p.page_num + " 页 (" + ts + ") -----\n" + String(p.text || "").trim());
      }
      return parts.join("\n\n") + "\n";
    },
    async exportZip() {
      if (this.exportingZip) return;
      if (typeof JSZip === "undefined") {
        this._toast("打包库未加载，请刷新页面后重试", "error");
        return;
      }
      var selected = this.getExportableLectures().filter(
        function (lec) { return this.exportSelection[lec.sub_id]; }, this
      );
      if (!selected.length) { this._toast("请至少选择一节课程", "error"); return; }

      var types = [];
      if (this.exportOptSummary) types.push({ dir: "摘要", ext: ".md", build: this._summaryMdFor.bind(this) });
      if (this.exportOptTranscript) types.push({ dir: "逐字稿", ext: ".txt", build: this._transcriptTxtFor.bind(this) });
      if (this.exportOptPpt) types.push({ dir: "PPT识别", ext: ".txt", build: this._pptTxtFor.bind(this) });
      if (!types.length) { this._toast("请至少选择一种内容（摘要 / 逐字稿 / PPT）", "error"); return; }
      if (!this.exportModeSeparate && !this.exportModeCombined) {
        this._toast("请选择打包方式（分开 / 合并 至少一种）", "error"); return;
      }

      this.exportingZip = true;
      try {
        var courseLabel = this._courseLabel();
        var zip = new JSZip();
        var totalFiles = 0;
        for (var t = 0; t < types.length; t++) {
          var ty = types[t];
          var folder = zip.folder(ty.dir);
          var combinedParts = [];
          for (var i = 0; i < selected.length; i++) {
            var lec = selected[i];
            var content = ty.build(lec);
            if (!content) continue;      // this lecture lacks this content
            if (this.exportModeSeparate) {
              folder.file(String(i + 1).padStart(2, "0") + "_" + this._lectureBase(lec) + ty.ext, content);
              totalFiles++;
            }
            if (this.exportModeCombined) combinedParts.push(content.trim());
          }
          if (this.exportModeCombined && combinedParts.length) {
            var sep = ty.ext === ".md" ? "\n\n---\n\n" : "\n\n\n";
            var header = (ty.ext === ".md" ? "# " : "") + courseLabel + "\n\n";
            folder.file("00_" + this._safeName(courseLabel) + ty.ext, header + combinedParts.join(sep) + "\n");
            totalFiles++;
          }
        }
        if (!totalFiles) {
          this._toast("所选课程没有对应的可导出内容", "error");
          return;
        }
        var blob = await zip.generateAsync({ type: "blob" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = this._safeName(courseLabel) + "_导出.zip";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        this._toast("已打包下载 " + totalFiles + " 个文件", "success");
        this.exportDialogOpen = false;
      } catch (e) {
        this._toast("打包失败：" + (e?.message || e), "error");
      } finally {
        this.exportingZip = false;
      }
    },

    // ── Multi-course batch export (Courses page) ─────────────────────────
    // ZIP only — whole courses, summaries only, no lecture picking, no PDF /
    // clipboard. Each course becomes a folder "课程 - 教授/" holding 00_<课程>.md
    // (combined, H1 course + H2 dates) and 01_<日期>.md … (per-lecture, H2 date).
    get batchExportCourses() {
      return (this.visibleCourses || []).filter(function (c) { return (c.summary_count || 0) > 0; });
    },
    openBatchExport() {
      var list = this.batchExportCourses;
      if (!list.length) { this._toast("暂无带摘要的课程可导出", "error"); return; }
      this.batchExportSelection = {};
      list.forEach((c) => { this.batchExportSelection[c.course_id] = true; });
      this.batchExportOpen = true;
    },
    closeBatchExport() {
      if (this.batchExporting) return;
      this.batchExportOpen = false;
    },
    isBatchCourseSelected(id) { return !!this.batchExportSelection[id]; },
    toggleBatchCourse(id, checked) { this.batchExportSelection[id] = !!checked; },
    batchSelectedCount() {
      return this.batchExportCourses.filter((c) => this.batchExportSelection[c.course_id]).length;
    },
    isBatchAllSelected() {
      var list = this.batchExportCourses;
      return list.length > 0 && list.every((c) => this.batchExportSelection[c.course_id]);
    },
    setBatchAll(checked) {
      this.batchExportCourses.forEach((c) => { this.batchExportSelection[c.course_id] = !!checked; });
    },
    async batchCourseExport() {
      if (this.batchExporting) return;
      if (typeof JSZip === "undefined") { this._toast("打包库未加载，请刷新页面后重试", "error"); return; }
      var courses = this.batchExportCourses.filter(
        function (c) { return this.batchExportSelection[c.course_id]; }, this
      );
      if (!courses.length) { this._toast("请至少选择一门课程", "error"); return; }
      var wantSum = this.batchOptSummary, wantTx = this.batchOptTranscript, wantPpt = this.batchOptPpt;
      if (!wantSum && !wantTx && !wantPpt) {
        this._toast("请至少选择一种内容（摘要 / 逐字稿 / PPT）", "error"); return;
      }

      this.batchExporting = true;
      try {
        var zip = new JSZip();
        var courseCount = 0, fileCount = 0;
        for (var ci = 0; ci < courses.length; ci++) {
          var c = courses[ci];
          var label = this._courseLabel(c);
          var allLecs = ICS.db.getLectures(c.course_id) || [];
          var folder = zip.folder(this._safeName(label));
          var sumParts = [];
          var usedCourse = false;
          for (var i = 0; i < allLecs.length; i++) {
            var lec = allLecs[i];
            // Same position-based prefix across types so 摘要/逐字稿/PPT files of
            // one lecture share the NN (01_日期.md ↔ 逐字稿/01_日期.txt).
            var nn = String(i + 1).padStart(2, "0") + "_" + this._lectureBase(lec);
            // Each content type gets its own subfolder (摘要/逐字稿/PPT识别) so the
            // layout is uniform — same as the single-course ZIP.
            if (wantSum) {
              var md = this._summaryMdFor(lec);           // "## 日期\n\n…", null if none
              if (md) { folder.folder("摘要").file(nn + ".md", md); sumParts.push(md.trim()); fileCount++; usedCourse = true; }
            }
            if (wantTx) {
              var tx = this._transcriptTxtFor(lec);
              if (tx) { folder.folder("逐字稿").file(nn + ".txt", tx); fileCount++; usedCourse = true; }
            }
            if (wantPpt) {
              var ppt = this._pptTxtFor(lec);
              if (ppt) { folder.folder("PPT识别").file(nn + ".txt", ppt); fileCount++; usedCourse = true; }
            }
          }
          // Summary also gets a combined 00_ file, inside the same 摘要/ subfolder
          // (H1 课程-教授 + H2 dates).
          if (wantSum && sumParts.length) {
            folder.folder("摘要").file("00_" + this._safeName(label) + ".md",
              "# " + label + "\n\n" + sumParts.join("\n\n---\n\n") + "\n");
            fileCount++;
          }
          if (usedCourse) courseCount++;
        }
        if (!fileCount) { this._toast("所选课程暂无可导出的对应内容", "error"); return; }
        var blob = await zip.generateAsync({ type: "blob" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = "iCourse_课程导出_" + courseCount + "门.zip";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        this._toast("已打包 " + courseCount + " 门课 · " + fileCount + " 个文件", "success");
        this.batchExportOpen = false;
      } catch (e) {
        this._toast("打包失败：" + (e?.message || e), "error");
      } finally {
        this.batchExporting = false;
      }
    },

    _collectLocalTrackedIds() {
      var ids = [];
      if (Array.isArray(this.subscribedIds) && this.subscribedIds.length) ids = ids.concat(this.subscribedIds);
      if (Array.isArray(this.trackedCourseIds)) ids = ids.concat(this.trackedCourseIds);
      else if (Array.isArray(this.trackedIds)) ids = ids.concat(this.trackedIds);
      else if (this.trackedCourses && typeof this.trackedCourses === "object") {
        ids = ids.concat(Object.keys(this.trackedCourses).filter((k) => this.trackedCourses[k]));
      }
      if (!ids.length) {
        try {
          for (var i = 0; i < localStorage.length; i++) {
            var k = localStorage.key(i) || "";
            if (/track/i.test(k)) {
              var parsed = JSON.parse(localStorage.getItem(k) || "[]");
              if (Array.isArray(parsed)) ids = ids.concat(parsed);
            }
          }
        } catch (e) {}
      }
      return Array.from(new Set(ids.map(String).filter(Boolean)));
    },

    async loadAutoTrackSettings() {
      var creds = _loadCreds();
      var token = creds?.token || this.config?.token || "";
      var owner = this.repoOwner || this.config?.owner || "";
      var repo = this.repoName || this.config?.repo || "";
      var branch = this.config?.codeBranch || "main";
      if (!token || !owner || !repo) return;
      this.autoTrackBusy = true;
      this.autoTrackStatus = "读取中…";
      try {
        var info = await ICS.github.getCheckWorkflowInfo(owner, repo, token);
        this.autoTrackEnabled = info.state === "active";
        this.autoTrackTime = await ICS.github.getCheckWorkflowTimeBJT(
          owner, repo, branch, token
        );
        this.autoTrackStatus = this.autoTrackEnabled ? ("当前已开启 · " + this.autoTrackTime) : "当前已关闭";
      } catch (e) {
        this.autoTrackStatus = "读取失败：" + e.message;
      } finally {
        this.autoTrackBusy = false;
      }
    },

    async saveAutoTrackSettings() {
      var creds = _loadCreds();
      var token = creds?.token || this.config?.token || "";
      var owner = this.repoOwner || this.config?.owner || "";
      var repo = this.repoName || this.config?.repo || "";
      var branch = this.config?.codeBranch || "main";
      if (!token || !owner || !repo) {
        this._toast("请先完成连接登录", "error");
        return;
      }
      this.autoTrackBusy = true;
      this.autoTrackStatus = "正在保存…";
      try {
        if (this.autoTrackEnabled) {
          var tracked = this._collectLocalTrackedIds();
          if (tracked.length) {
            await ICS.github.setCourseIdsSecret(owner, repo, token, tracked);
          }
          await ICS.github.updateCheckWorkflowTimeBJT(owner, repo, branch, token, this.autoTrackTime);
        }
        await ICS.github.setCheckWorkflowEnabled(owner, repo, token, this.autoTrackEnabled);
        this.autoTrackStatus = this.autoTrackEnabled
          ? ("已开启（每日 " + this.autoTrackTime + "）")
          : "已关闭（即刻生效）";
        this._toast(this.autoTrackStatus, "success");
      } catch (e) {
        this.autoTrackStatus = "保存失败：" + e.message;
        this._toast(this.autoTrackStatus, "error");
      } finally {
        this.autoTrackBusy = false;
      }
    },

    // ── Config self-test: run LLM / email check in the cloud and report ──
    // Secret NAMES the frontend can see (values stay write-only) — lets us
    // detect "not configured" instantly, with no cloud action.
    _LLM_KEY_SECRETS: ["DEEPSEEK_API_KEY", "GEMINI_API_KEY", "DASHSCOPE_API_KEY",
                       "CUSTOM_PROVIDER_1_API_KEY", "CUSTOM_PROVIDER_2_API_KEY"],
    _EMAIL_SECRETS: ["SMTP_EMAIL", "SMTP_PASSWORD", "RECEIVER_EMAIL"],
    _secretNamesCache: null,
    _secretNamesAt: 0,
    async _loadSecretNames(force) {
      var now = Date.now();
      if (!force && this._secretNamesCache && (now - this._secretNamesAt) < 60000) {
        return this._secretNamesCache;
      }
      var creds = _loadCreds();
      var token = creds?.token || this.config?.token || "";
      var owner = this.repoOwner || this.config?.owner || "";
      var repo = this.repoName || this.config?.repo || "";
      if (!token || !owner || !repo) throw new Error("未登录");
      var names = await ICS.github.listSecretNames(owner, repo, token);
      this._secretNamesCache = names;
      this._secretNamesAt = now;
      return names;
    },

    testApi() { return this._runConfigTest("llm", "Api"); },
    testEmail() { return this._runConfigTest("email", "Email"); },
    async _runConfigTest(scope, key) {
      var busyK = "test" + key + "Busy", statusK = "test" + key + "Status", urlK = "test" + key + "Url";
      if (this[busyK]) return;
      var creds = _loadCreds();
      var token = creds?.token || this.config?.token || "";
      var owner = this.repoOwner || this.config?.owner || "";
      var repo = this.repoName || this.config?.repo || "";
      var branch = this.config?.codeBranch || "main";
      if (!token || !owner || !repo) {
        this._toast("请先完成连接登录", "error");
        return;
      }
      this[busyK] = true;
      this[urlK] = "";
      this[statusK] = "正在检查配置…";
      try {
        // Client-side pre-check: is it configured at all?  If not, say so
        // instantly and do NOT spin up a cloud action.  If we can't read the
        // secret list (PAT lacks Secrets:Read), fall through to the cloud.
        var names = null;
        try { names = await this._loadSecretNames(true); } catch (e) { names = null; }
        if (names) {
          if (scope === "email") {
            var missing = this._EMAIL_SECRETS.filter(function (n) { return !names.has(n); });
            if (missing.length) {
              this[statusK] = "未配置邮箱 ✗：缺少 " + missing.join("、") + "。请先在仓库 Secrets 设置后再测。";
              this._toast("未配置邮箱，未触发云端", "error");
              return;
            }
          } else {
            var hasKey = this._LLM_KEY_SECRETS.some(function (n) { return names.has(n); });
            if (!hasKey) {
              this[statusK] = "未配置 API ✗：未找到任何模型 key（DEEPSEEK / GEMINI / DASHSCOPE / CUSTOM…）。";
              this._toast("未配置 API，未触发云端", "error");
              return;
            }
          }
        }
        var since = Date.now() - 10000; // tolerate minor clock skew
        this[statusK] = "正在触发…";
        await ICS.github.triggerTestConfigWorkflow(owner, repo, branch, token, scope);
        this[statusK] = "已触发，等待云端运行…（约 1–2 分钟）";
        var run = null;
        for (var i = 0; i < 60; i++) {           // poll up to ~3 min
          await new Promise(function (r) { setTimeout(r, 3000); });
          var latest = null;
          try {
            latest = await ICS.github.getLatestWorkflowRun(owner, repo, "test_config.yml", token);
          } catch (e) { continue; }
          if (!latest) continue;
          if (new Date(latest.created_at).getTime() < since) continue; // old run
          run = latest;
          this[urlK] = latest.html_url || "";
          if (latest.status === "completed") break;
          this[statusK] = "云端运行中…";
        }
        if (!run || run.status !== "completed") {
          this[statusK] = "等待超时，请稍后到 Actions 查看本次结果。";
          this._toast(this[statusK], "error");
          return;
        }
        if (run.conclusion === "success") {
          this[statusK] = scope === "email"
            ? "✅ 邮箱可用：登录成功，并已发出一封测试邮件（去收件箱/垃圾箱确认收到）。"
            : "✅ API 可用：至少一个模型能用。详情（含各模型/Gemini 是否 503）见运行日志。";
          this._toast("测试通过 ✅", "success");
        } else {
          this[statusK] = "❌ 未通过（" + (run.conclusion || "失败") + "）。点下方链接看日志里的 [FAIL] 行。";
          this._toast("测试未通过 ❌", "error");
        }
      } catch (e) {
        this[statusK] = "触发失败：" + (e?.message || e);
        this._toast(this[statusK], "error");
      } finally {
        this[busyK] = false;
      }
    },

    // PDF layout prefs persist in localStorage so they're remembered per device.
    _PDF_PREFS_KEY: "ics_pdf_prefs",
    // Notes-column width as a fraction of the printable content width.
    _PDF_SPLIT_FRACTIONS: { "none": 0, "8:2": 0.2, "7.5:2.5": 0.25, "7:3": 0.3, "6.5:3.5": 0.35 },
    _PDF_FONT_SIZES: [10.5, 11, 12, 13, 14],
    _PDF_LINE_HEIGHTS: [1, 1.25, 1.5, 1.6, 1.8],
    _loadPdfPrefs() {
      try {
        var p = JSON.parse(localStorage.getItem(this._PDF_PREFS_KEY) || "{}") || {};
        if (p.orient === "portrait" || p.orient === "landscape") this.pdfOrient = p.orient;
        if (this._PDF_SPLIT_FRACTIONS[p.split] !== undefined) this.pdfSplit = p.split;
        if (["dots", "lines", "blank"].indexOf(p.pattern) !== -1) this.pdfPattern = p.pattern;
        if (this._PDF_FONT_SIZES.indexOf(Number(p.fontSize)) !== -1) this.pdfFontSize = Number(p.fontSize);
        if (this._PDF_LINE_HEIGHTS.indexOf(Number(p.lineHeight)) !== -1) this.pdfLineHeight = Number(p.lineHeight);
      } catch (e) { /* defaults stand */ }
    },
    _savePdfPrefs() {
      try {
        localStorage.setItem(this._PDF_PREFS_KEY, JSON.stringify({
          orient: this.pdfOrient, split: this.pdfSplit, pattern: this.pdfPattern,
          fontSize: this.pdfFontSize, lineHeight: this.pdfLineHeight,
        }));
      } catch (e) { /* non-fatal */ }
    },
    async exportSelectedToPdf(lecturesOverride) {
      var self = this;
      // lecturesOverride lets the per-lecture export reuse this whole print
      // pipeline for a single lecture; without it, use the dialog's selection.
      var selected = Array.isArray(lecturesOverride)
        ? lecturesOverride.filter(function (lec) { return lec && lec.summary && lec.summary.trim(); })
        : this.getExportableLectures().filter(
            function (lec) { return this.exportSelection[lec.sub_id] && lec.summary && lec.summary.trim(); }, this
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

      var courseTitle = this._courseLabel();
      var pattern = this.pdfPattern || "dots";
      var isLandscape = this.pdfOrient === "landscape";
      // Notes column = fraction of printable width (A4 minus @page margins):
      // portrait 210-16-14=180mm, landscape 297-16-14=267mm.
      var splitFrac = this._PDF_SPLIT_FRACTIONS[this.pdfSplit];
      if (splitFrac === undefined) splitFrac = 0.3;
      var hasNotes = splitFrac > 0;
      var contentW = isLandscape ? 267 : 180;
      var notesW = Math.round(contentW * splitFrac);          // #print-container padding-right
      var overlayW = Math.max(0, notesW - 5);                 // overlay a touch narrower than the gap
      var bodyFs = Number(this.pdfFontSize) || 10.5;          // pt
      var bodyLh = Number(this.pdfLineHeight) || 1.5;
      var isMulti = selected.length > 1;
      var docTitle = isMulti
        ? (courseTitle + "_期末合订笔记")
        : ((selected[0].date ? selected[0].date + "_" : "") + (selected[0].sub_title || courseTitle));

      // 自动识别【课程事项提醒】并渲染成高亮提示卡片
      var enhanceNoticeCard = function (container) {
        var children = Array.from(container.children);
        for (var i = 0; i < children.length; i++) {
          var el = children[i];
          var text = (el.textContent || "").trim();
          if (text.includes("课程事项提醒")) {
            if (/^H[1-5]$/.test(el.tagName)) {
              var card = document.createElement("div");
              card.className = "notice-card";
              el.parentNode.insertBefore(card, el);
              card.appendChild(el);
              var next = card.nextElementSibling;
              while (next && !/^H[1-4]$/.test(next.tagName) && next.tagName !== "HR") {
                var toMove = next;
                next = next.nextElementSibling;
                card.appendChild(toMove);
              }
              break;
            } else if (el.tagName === "P" || el.tagName === "BLOCKQUOTE") {
              var card2 = document.createElement("div");
              card2.className = "notice-card";
              el.parentNode.insertBefore(card2, el);
              card2.appendChild(el);
              if (card2.nextElementSibling && (card2.nextElementSibling.tagName === "UL" || card2.nextElementSibling.tagName === "OL")) {
                card2.appendChild(card2.nextElementSibling);
              }
              break;
            }
          }
        }
      };

      // 自动提取各级标题生成紧凑双栏「本节知识脉络」
      var buildTocHtml = function (bodyEl, secId) {
        var headings = Array.from(bodyEl.querySelectorAll("h2, h3, h4")).filter(function (h) {
          return !h.closest(".notice-card");
        });
        if (headings.length < 2) return "";
        var items = headings.map(function (h, hi) {
          var hid = secId + "-h" + hi;
          h.id = hid;                                 // anchor target inside the body
          var isMajor = (h.tagName === "H2" || h.tagName === "H3");
          var cls = isMajor ? "toc-h3" : "toc-h4";
          var prefix = isMajor ? "▪ " : "· ";
          // Real <a href="#id"> — Chrome's Save-as-PDF keeps internal links
          // clickable, so this TOC jumps to the section in the exported PDF.
          return '<li class="' + cls + '"><a href="#' + hid + '">' + esc(prefix + h.textContent.trim()) + "</a></li>";
        }).join("");
        return '<div class="print-toc"><div class="print-toc-title">本节知识脉络</div><ul class="print-toc-list">' + items + "</ul></div>";
      };

      var sectionsHtml = selected.map(function (lec, idx) {
        var mdText = String(self._summaryTextFor(lec) || "").replace(/(\$\$[\s\S]+?\$\$|\$[^\n$]+?\$)/g, function (m) {
          return m.replace(/(\\[,;:!])\s*\^/g, "$1{}^");
        });
        var bodyEl = document.createElement("div");
        bodyEl.className = "markdown-body";
        bodyEl.innerHTML = ICS.render.renderMarkdown(mdText);
        enhanceNoticeCard(bodyEl);

        var tocHtml = buildTocHtml(bodyEl, "sec" + idx);
        var metaLabel = isMulti ? ("第 " + (idx + 1) + " / " + selected.length + " 讲") : "";
        return '<section class="print-lesson" id="lec-' + idx + '">' +
          '<div class="print-header">' +
            '<div class="print-course-tag">' + esc(courseTitle) + '</div>' +
            '<h1 class="print-title">' + esc(self._lectureDateLabel(lec)) + '</h1>' +
            '<div class="print-meta">' + esc(metaLabel) + '</div>' +
          '</div>' +
          tocHtml +
          bodyEl.outerHTML +
        '</section>';
      }).join("");

      // Master clickable TOC for a multi-lecture (合订) export; it sits on its
      // own page (the first .print-lesson then page-breaks after it).
      var masterToc = "";
      if (isMulti) {
        var mtItems = selected.map(function (lec, idx) {
          var t = self._lectureDateLabel(lec) || ("第 " + (idx + 1) + " 讲");
          return '<li><a href="#lec-' + idx + '">' + esc(t) + "</a></li>";
        }).join("");
        masterToc = '<div class="print-toc master-toc"><div class="print-toc-title">目录 · 共 ' +
          selected.length + ' 讲</div><ol class="master-toc-list">' + mtItems + "</ol></div>";
      }

      var katexTags = Array.from(document.querySelectorAll('link[href*="katex"], script[src*="katex"]'))
        .map(function (el) { return el.outerHTML; }).join("\n");

      var overlayClass = hasNotes ? ("active pattern-" + pattern) : "";
      var pageCss = "@page { size: A4 " + (isLandscape ? "landscape" : "portrait") + "; " +
        "margin: " + (isLandscape ? "14mm 14mm 14mm 16mm" : "16mm 14mm 16mm 16mm") + "; " +
        '@bottom-center { content: counter(page) " / " counter(pages); font-size: 8.5pt; color: #64748b; } }';

      var printWin = window.open("", "_blank");
      if (!printWin) {
        this._toast("浏览器拦截了弹窗，请允许本站弹出窗口后重试", "error");
        return;
      }
      printWin.document.open();
      printWin.document.write(
        '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">' +
        '<title>' + esc(docTitle) + '</title>' +
        katexTags +
        '<style>' +
        pageCss +
        '*{-webkit-print-color-adjust:exact !important;print-color-adjust:exact !important;}' +
        'body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#111827;background:#fff;}' +
        '#print-container{box-sizing:border-box;width:100%;' + (hasNotes ? ('padding-right:' + notesW + 'mm;') : '') + '}' +
        '#print-margin-overlay{display:none;}' +
        '#print-margin-overlay.active{display:block;position:fixed;top:0;right:0;bottom:0;width:' + overlayW + 'mm;border-left:1px dashed #cbd5e1;padding-left:3mm;box-sizing:border-box;pointer-events:none;}' +
        '#print-margin-overlay .margin-label{font-size:7.5pt;color:#94a3b8;letter-spacing:0.8px;padding-top:0.5mm;font-weight:600;}' +
        '#print-margin-overlay.pattern-dots{background-image:radial-gradient(#cbd5e1 0.75px,transparent 0.75px);background-size:5mm 5mm;background-position:2mm 6mm;}' +
        '#print-margin-overlay.pattern-lines{background-image:repeating-linear-gradient(to bottom,transparent 0,transparent 6.8mm,#e2e8f0 6.8mm,#e2e8f0 7mm);background-position:0 7mm;}' +
        '#print-margin-overlay.pattern-blank{background:#ffffff;}' +
        '.print-lesson{break-before:page;page-break-before:always;}' +
        '.print-lesson:first-child{break-before:auto;page-break-before:auto;}' +
        '.print-header{border-bottom:2px solid #1e3a8a;padding-bottom:8px;margin-bottom:14px;}' +
        '.print-course-tag{display:inline-block;font-size:8.5pt;color:#1d4ed8;background:#dbeafe;padding:2px 8px;border-radius:4px;font-weight:600;margin-bottom:5px;}' +
        '.print-title{font-size:14.5pt;font-weight:700;color:#111827;margin:0 0 4px 0;line-height:1.35;}' +
        '.print-meta{font-size:8.5pt;color:#64748b;}' +
        '.print-toc{background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 12px;margin-bottom:16px;break-inside:avoid;page-break-inside:avoid;}' +
        '.print-toc-title{font-size:8.5pt;font-weight:700;color:#334155;margin-bottom:5px;text-transform:uppercase;letter-spacing:0.5px;}' +
        '.print-toc-list{list-style:none;margin:0;padding:0;column-count:2;column-gap:16px;font-size:8.5pt;line-height:1.5;color:#475569;}' +
        '.print-toc-list li.toc-h3{font-weight:600;color:#1e293b;margin-top:2px;}' +
        '.print-toc-list li.toc-h4{padding-left:10px;color:#64748b;}' +
        '.notice-card{background:#fffbeb !important;border:1px solid #fde68a;border-left:4px solid #d97706;border-radius:6px;padding:12px 16px;margin:0 0 18px 0;break-inside:avoid;page-break-inside:avoid;}' +
        '.notice-card h2,.notice-card h3,.notice-card h4{color:#b45309 !important;border-bottom:none !important;margin:0 0 6px 0 !important;padding-bottom:0 !important;font-size:10.5pt !important;}' +
        '.notice-card p:last-child,.notice-card ul:last-child{margin-bottom:0;}' +
        '.markdown-body{font-size:' + bodyFs + 'pt;line-height:' + bodyLh + ';color:#111827;}' +
        '.markdown-body h2,.markdown-body h3{font-size:1.22em;color:#111827;margin:16px 0 6px;padding-bottom:3px;border-bottom:1.5px solid #e5e7eb;break-after:avoid;page-break-after:avoid;}' +
        '.markdown-body h2:first-child,.markdown-body h3:first-child{margin-top:0;}' +
        '.markdown-body h4{font-size:1.06em;color:#1e40af;margin:12px 0 4px;break-after:avoid;page-break-after:avoid;}' +
        '.markdown-body h5{font-size:1em;color:#374151;margin:8px 0 3px;break-after:avoid;page-break-after:avoid;}' +
        '.markdown-body p{margin:0 0 7px;orphans:3;widows:3;}' +
        '.markdown-body strong{color:#111827;font-weight:600;}' +
        '.markdown-body ul,.markdown-body ol{margin:0 0 7px;padding-left:18px;}' +
        '.markdown-body li{margin-bottom:3px;}' +
        '.markdown-body blockquote{margin:10px 0;padding:8px 12px;border-left:4px solid #3b82f6;background:#f8fafc;color:#475569;border-radius:0 6px 6px 0;break-inside:avoid;page-break-inside:avoid;}' +
        '.markdown-body code{background:#f3f4f6;padding:1px 4px;border-radius:4px;font-family:Consolas,monospace;font-size:0.9em;}' +
        '.markdown-body pre{background:#f8fafc;padding:10px;border-radius:6px;overflow-x:auto;border:1px solid #e5e7eb;font-size:0.88em;break-inside:avoid;page-break-inside:avoid;}' +
        '.markdown-body table{border-collapse:collapse;width:100%;margin:12px 0;font-size:0.9em;table-layout:fixed;word-wrap:break-word;break-inside:avoid;page-break-inside:avoid;}' +
        '.markdown-body th,.markdown-body td{border:1px solid #d1d5db;padding:4px 6px;text-align:left;}' +
        '.markdown-body th{background:#f3f4f6;font-weight:600;}' +
        '.markdown-body hr{border:none;border-top:1px solid #e5e7eb;margin:16px 0;}' +
        '.katex-display{font-size:0.9em;overflow:hidden;break-inside:avoid;page-break-inside:avoid;}' +
        '.print-toc-list a,.master-toc-list a{color:inherit;text-decoration:none;}' +
        '.master-toc-list{margin:0;padding-left:20px;line-height:1.9;color:#334155;font-size:10pt;}' +
        '.master-toc-list li{margin:2px 0;}' +
        '@media screen{body{padding:24px 32px;background:#f3f4f6;} #print-container{background:#fff;max-width:900px;margin:0 auto;padding:28px 36px;box-shadow:0 2px 8px rgba(0,0,0,0.08);} #print-margin-overlay.active{display:none;}}' +
        '</style></head><body>' +
        '<div id="print-margin-overlay" class="' + overlayClass + '"><div class="margin-label">NOTES / 课本补充</div></div>' +
        '<div id="print-container">' + masterToc + sectionsHtml + '</div>' +
        '<script>window.addEventListener("load",function(){' +
        // renderMarkdown converts all math to \[ \] / \( \) (see render.js
        // _stashFormulas), so the print window MUST match those delimiters —
        // not just $$ / $ — or every formula stays literal in the PDF.
        'if(window.renderMathInElement){try{window.renderMathInElement(document.body,{delimiters:[{left:"$$",right:"$$",display:true},{left:"\\\\[",right:"\\\\]",display:true},{left:"\\\\(",right:"\\\\)",display:false},{left:"$",right:"$",display:false}],throwOnError:false});}catch(e){}}' +
        // Open the browser print dialog (its own preview reflects the chosen
        // font size / line height / column split); the user picks "Save as PDF".
        'setTimeout(function(){window.print();},350);' +
        '});</script></body></html>'
      );
      printWin.document.close();
      this.exportDialogOpen = false;
    },

    async exportSelectedToClipboard() {
      // Client-side markdown export: concatenate transcript + summary
      // for selected lectures and copy to clipboard.  No server needed.
      var selected = this.getExportableLectures().filter(
        function (lec) { return this.exportSelection[lec.sub_id] && lec.summary && lec.summary.trim(); }, this
      );
      if (!selected.length) {
        this._toast("请至少选择一节课程", "error");
        return;
      }
      var lines = [
        "# " + this._courseLabel(),
        "",
      ];
      for (var i = 0; i < selected.length; i++) {
        var lec = selected[i];
        lines.push("## " + this._lectureDateLabel(lec));
        lines.push("");
        var sm = this._summaryTextFor(lec);
        if (sm && sm.trim()) {
          lines.push(this._mathToDollar(sm.trim()));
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

    // ── Per-lecture export (detail view): act on currentLecture alone ─────
    async copyLectureMarkdown() {
      this.lectureExportOpen = false;
      var lec = this.currentLecture;
      if (!lec) return;
      var sm = this._summaryTextFor(lec);
      if (!sm || !sm.trim()) { this._toast("本节暂无摘要可复制", "error"); return; }
      // A per-lecture export (from inside a course) carries no course H1 —
      // just the date as a level-2 heading, so it nests under an existing
      // note's title when pasted into Obsidian.
      var md = "## " + this._lectureHeading(lec) + "\n\n" + this._mathToDollar(sm.trim()) + "\n";
      try {
        await navigator.clipboard.writeText(md);
        this._toast("已复制本节 Markdown（公式已转为 Obsidian 格式）", "success");
      } catch (e) {
        this._toast("复制失败：" + (e?.message || "unknown"), "error");
      }
    },
    async exportLecturePdf() {
      this.lectureExportOpen = false;
      var lec = this.currentLecture;
      if (!lec) return;
      if (!lec.summary || !lec.summary.trim()) { this._toast("本节暂无摘要，无法导出 PDF", "error"); return; }
      await this.exportSelectedToPdf([lec]);
    },
    async exportLectureZip() {
      this.lectureExportOpen = false;
      var lec = this.currentLecture;
      if (!lec) return;
      if (typeof JSZip === "undefined") { this._toast("打包库未加载，请刷新页面后重试", "error"); return; }
      this.exportingZip = true;
      try {
        var zip = new JSZip();
        var base = this._lectureBase(lec);
        var n = 0;
        var md = this._summaryMdFor(lec);          // summary (.md, Obsidian-friendly)
        if (md) { zip.file("摘要_" + base + ".md", md); n++; }
        var tx = this._transcriptTxtFor(lec);      // transcript (.txt)
        if (tx) { zip.file("逐字稿_" + base + ".txt", tx); n++; }
        var ppt = this._pptTxtFor(lec);            // PPT OCR (.txt)
        if (ppt) { zip.file("PPT识别_" + base + ".txt", ppt); n++; }
        if (!n) { this._toast("本节没有可导出的内容", "error"); return; }
        var blob = await zip.generateAsync({ type: "blob" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = base + "_导出.zip";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        this._toast("已打包下载本节内容（" + n + " 个文件）", "success");
      } catch (e) {
        this._toast("打包失败：" + (e?.message || e), "error");
      } finally {
        this.exportingZip = false;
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

    // ── Recycle bin (trash) — course-level, 15-day retention ────────────
    // trash.json lives on the `meta` branch (never force-pushed like data),
    // listing {course_id, title, trashed_at}. Trashing hides the course in
    // the UI and schedules deletion; a daily GC workflow purges >15d items.
    get visibleCourses() {
      var trashed = this.trashedIds || {};
      return (this.courses || []).filter(function (c) { return !trashed[String(c.course_id)]; });
    },
    _rebuildTrashedIds() {
      var m = {};
      (this.trashList || []).forEach(function (it) { m[String(it.course_id)] = true; });
      this.trashedIds = m;
    },
    async loadTrash() {
      var creds = _loadCreds();
      if (!creds?.token || !this.repoOwner || !this.repoName) return;
      try {
        var r = await ICS.github.getTrash(this.repoOwner, this.repoName, creds.token);
        this.trashList = Array.isArray(r.list) ? r.list : [];
        this.trashSha = r.sha;
        this._rebuildTrashedIds();
        await this._reconcileTrashAgainstDb();
      } catch (e) {
        // Non-fatal: if meta/trash.json can't be read, just show all courses.
        console.warn("loadTrash failed:", e && e.message);
      }
    },
    // A course that was re-processed AFTER it was trashed (its latest
    // processed_at is newer than trashed_at) should come back to the course
    // list automatically — re-running it is the user's intent to revive it,
    // whether it was soft-trashed or purged-then-reappeared. Drop those entries
    // from trash.json so they stop being hidden.
    async _reconcileTrashAgainstDb() {
      if (!Array.isArray(this.trashList) || !this.trashList.length) return;
      var byId = {};
      var courses = (this.courses && this.courses.length)
        ? this.courses
        : (ICS.db.getCourses() || []);
      courses.forEach(function (c) { byId[String(c.course_id)] = c; });
      var revived = {};
      this.trashList.forEach(function (it) {
        var c = byId[String(it.course_id)];
        if (!c || !c.last_updated) return;
        var tt = Date.parse(it.trashed_at);
        var lu = Date.parse(c.last_updated);
        if (!isNaN(tt) && !isNaN(lu) && lu > tt) revived[String(it.course_id)] = true;
      });
      if (!Object.keys(revived).length) return;
      // Un-hide locally right away so the course list is correct this render.
      this.trashList = this.trashList.filter(function (it) { return !revived[String(it.course_id)]; });
      this._rebuildTrashedIds();
      // Persist the removal to trash.json (best-effort; the local state above
      // already fixes the view even if this write can't run).
      try {
        var creds = _loadCreds();
        if (!creds?.token) return;
        var res = await ICS.github.putTrashOp(this.repoOwner, this.repoName, creds.token, function (list) {
          return list.filter(function (it) { return !revived[String(it.course_id)]; });
        });
        this.trashList = res.list;
        this.trashSha = res.sha;
        this._rebuildTrashedIds();
      } catch (e) {
        console.warn("reconcileTrash write failed:", e && e.message);
      }
    },
    openTrash() {
      this.navigate("trash");
      this.loadTrash();
    },
    _TRASH_RETENTION_DAYS: 15,
    trashDaysLeft(item) {
      var t = Date.parse(item.trashed_at);
      if (isNaN(t)) return this._TRASH_RETENTION_DAYS;
      var elapsed = (Date.now() - t) / 86400000;
      return Math.max(0, Math.ceil(this._TRASH_RETENTION_DAYS - elapsed));
    },
    _unsubscribeCourse(courseId) {
      // Best-effort: drop the course from COURSE_IDS (write-only secret, so we
      // re-PUT the full list minus this id using the local subscription cache)
      // and mark it excluded so the subscription editor won't re-add it.
      try {
        var creds = _loadCreds();
        if (!creds?.token) return;
        var cacheKey = this._subscriptionCacheKey();
        var cached = null;
        try { cached = JSON.parse(localStorage.getItem(cacheKey) || "null"); } catch {}
        var ids = (cached && Array.isArray(cached.ids)) ? cached.ids.map(String) : null;
        if (ids && ids.indexOf(String(courseId)) !== -1) {
          var remaining = ids.filter(function (x) { return String(x) !== String(courseId); });
          ICS.github.setCourseIdsSecret(this.repoOwner, this.repoName, creds.token, remaining)
            .catch(function () {});
          localStorage.setItem(cacheKey, JSON.stringify({ ids: remaining, updatedAt: new Date().toISOString() }));
        }
        var ex = this._loadExcludedIds();
        ex.add(String(courseId));
        this._saveExcludedIds(ex);
      } catch (e) { /* best-effort */ }
    },
    async moveCurrentCourseToTrash() {
      if (this.trashBusy) return;
      var course = this.currentCourse;
      if (!course || !course.course_id) { this._toast("没有可移动的课程", "error"); return; }
      var creds = _loadCreds();
      if (!creds?.token) { this._toast("未登录或 PAT 缺失", "error"); return; }
      if (!confirm("把《" + (course.title || course.course_id) + "》移到垃圾桶？\n\n会从列表隐藏并停止每日追踪，保留 " +
        this._TRASH_RETENTION_DAYS + " 天，期间可随时恢复；" + this._TRASH_RETENTION_DAYS + " 天后自动彻底删除。")) return;
      this.trashBusy = true;
      try {
        var cid = String(course.course_id);
        var title = course.title || "";
        var r = await ICS.github.putTrashOp(this.repoOwner, this.repoName, creds.token, function (list) {
          var filtered = list.filter(function (it) { return String(it.course_id) !== cid; });
          filtered.push({ course_id: cid, title: title, trashed_at: new Date().toISOString() });
          return filtered;
        });
        this.trashList = r.list;
        this.trashSha = r.sha;
        this._rebuildTrashedIds();
        this._unsubscribeCourse(course.course_id);
        this._toast("已移到垃圾桶（保留 " + this._TRASH_RETENTION_DAYS + " 天）", "success");
        this._go("courses");
      } catch (e) {
        this._toast(e?.message || "移到垃圾桶失败", "error");
      } finally {
        this.trashBusy = false;
      }
    },
    async restoreFromTrash(courseId) {
      if (this.trashBusy) return;
      var creds = _loadCreds();
      if (!creds?.token) { this._toast("未登录或 PAT 缺失", "error"); return; }
      this.trashBusy = true;
      try {
        var cid = String(courseId);
        var r = await ICS.github.putTrashOp(this.repoOwner, this.repoName, creds.token, function (list) {
          return list.filter(function (it) { return String(it.course_id) !== cid; });
        });
        this.trashList = r.list;
        this.trashSha = r.sha;
        this._rebuildTrashedIds();
        this._toast("已恢复（如需重新追踪请到订阅里添加）", "success");
      } catch (e) {
        this._toast(e?.message || "恢复失败", "error");
      } finally {
        this.trashBusy = false;
      }
    },
    async purgeFromTrash(courseId) {
      if (this.trashBusy) return;
      var creds = _loadCreds();
      if (!creds?.token) { this._toast("未登录或 PAT 缺失", "error"); return; }
      var item = (this.trashList || []).find(function (it) { return String(it.course_id) === String(courseId); });
      if (!confirm("立即彻底删除《" + ((item && item.title) || courseId) + "》？\n\n会马上从远端数据库永久删除，不可恢复。")) return;
      this.trashBusy = true;
      try {
        await ICS.github.triggerDeleteWorkflow(
          this.repoOwner, this.repoName, "main", creds.token, [String(courseId)], null,
        );
        var cid = String(courseId);
        var r = await ICS.github.putTrashOp(this.repoOwner, this.repoName, creds.token, function (list) {
          return list.filter(function (it) { return String(it.course_id) !== cid; });
        });
        this.trashList = r.list;
        this.trashSha = r.sha;
        this._rebuildTrashedIds();
        this._toast("已触发彻底删除，数据将在几分钟内从远端清除", "success");
      } catch (e) {
        this._toast(e?.message || "删除失败", "error");
      } finally {
        this.trashBusy = false;
      }
    },

    // ── Floating outline / nav panel ───────────────────────────────────
    _FP_KEY: "ics_floatpanel_v1",
    fpLoad() {
      try {
        var saved = JSON.parse(localStorage.getItem(this._FP_KEY) || "null");
        if (saved && typeof saved === "object") this.fp = Object.assign(this.fp, saved);
      } catch (e) { /* keep defaults */ }
      // First run: dock bottom-left-ish but out of the way; clamp to viewport.
      if (typeof this.fp.x !== "number") this.fp.x = 20;
      if (typeof this.fp.y !== "number") this.fp.y = 120;
      this._fpClamp();
    },
    fpSave() {
      try { localStorage.setItem(this._FP_KEY, JSON.stringify(this.fp)); } catch (e) {}
    },
    _fpClamp() {
      var vw = window.innerWidth, vh = window.innerHeight;
      this.fp.w = Math.min(Math.max(220, this.fp.w), Math.max(220, vw - 20));
      this.fp.h = Math.min(Math.max(160, this.fp.h), Math.max(160, vh - 20));
      this.fp.x = Math.min(Math.max(0, this.fp.x), Math.max(0, vw - 60));
      this.fp.y = Math.min(Math.max(0, this.fp.y), Math.max(0, vh - 48));
    },
    fpStyle() {
      var s = "left:" + Math.round(this.fp.x) + "px;top:" + Math.round(this.fp.y) + "px;"
            + "width:" + Math.round(this.fp.w) + "px;";
      if (!this.fp.collapsed) s += "height:" + Math.round(this.fp.h) + "px;";
      return s;
    },
    get fpVisible() {
      return this.fp.open && ["courses", "lectures", "detail"].indexOf(this.view) !== -1;
    },
    fpToggleCollapse() { this.fp.collapsed = !this.fp.collapsed; this.fpSave(); },
    fpContextLabel() {
      if (this.view === "courses") return "我的课程";
      if (this.view === "lectures") return (this.currentCourse && this.currentCourse.title) ? this.currentCourse.title : "课程目录";
      if (this.view === "detail") return "本节目录";
      return "目录";
    },
    fpDragStart(e) {
      if (e.button != null && e.button !== 0) return;
      e.preventDefault();
      var self = this, sx = e.clientX, sy = e.clientY, ox = this.fp.x, oy = this.fp.y;
      function mv(ev) { self.fp.x = ox + (ev.clientX - sx); self.fp.y = oy + (ev.clientY - sy); }
      function up() {
        document.removeEventListener("mousemove", mv);
        document.removeEventListener("mouseup", up);
        self._fpClamp(); self.fpSave();
      }
      document.addEventListener("mousemove", mv);
      document.addEventListener("mouseup", up);
    },
    fpResizeStart(e) {
      e.preventDefault(); e.stopPropagation();
      var self = this, sx = e.clientX, sy = e.clientY, ow = this.fp.w, oh = this.fp.h;
      function mv(ev) {
        self.fp.w = Math.max(220, ow + (ev.clientX - sx));
        self.fp.h = Math.max(160, oh + (ev.clientY - sy));
      }
      function up() {
        document.removeEventListener("mousemove", mv);
        document.removeEventListener("mouseup", up);
        self._fpClamp(); self.fpSave();
      }
      document.addEventListener("mousemove", mv);
      document.addEventListener("mouseup", up);
    },
    // courses mode: courses that actually have generated summaries
    get fpSavedCourses() {
      return (this.visibleCourses || []).filter(function (c) { return (c.summary_count || 0) > 0; });
    },
    // lectures mode: per-lecture derived topic title (3-layer heuristic)
    get fpLectureTopics() {
      var self = this;
      return (this.lectures || []).map(function (lec) {
        return { sub_id: lec.sub_id, state: lec.state, topic: self._lectureTopic(lec), sub_title: lec.sub_title };
      });
    },
    _lectureTopic(lec) {
      // 0) an AI-generated title always wins
      var ai = (this.titleMap || {})[lec.sub_id];
      if (ai && ai.title) return ai.title;
      // 1) the first real (non-reminder) ### heading — usually the cleanest
      //    topic ("导论：…", "亚非作家运动的分裂…"). Use the pinned version so the
      //    derived title matches what the card/detail actually show.
      var sm = this.activeSummary(lec);
      var t = this._firstSummaryHeading(sm);
      if (t) return t;
      // 2) no content heading (the top heading is just 【课程事项提醒】): pull
      //    a "本节课…" topic-preview sentence from the reminder/intro body.
      t = this._reminderTopicSentence(sm);
      if (t) return t;
      // 3) fall back to the date/period
      return lec.sub_title || ("课次 " + lec.sub_id);
    },
    // Pull a "本节课/本讲…" preview sentence out of the summary, but only when
    // it actually describes the lecture's topic — skip logistics reminders
    // (homework, breaks, workshops) so those never become a bad title.
    _TOPIC_LEAD: /^(本节课|本讲|这节课|本次课|本堂课)/,
    _TOPIC_VERB: /(为|以|是|围绕|探讨|讲授|讲述|讲解|分析|梳理|聚焦|介绍|延续|核心问题|主题|关注|探讨的是|讨论)/,
    _LOGISTICS: /(作业|截止|提交|休息|分组|小组活动|工作坊|幻灯片|eLearning|讲义|评分|签到|考勤|测验|小测|名单|分享了|截止时间|deadline|workshop|handout)/i,
    _reminderTopicSentence(summary) {
      if (!summary) return "";
      // Look only near the top (the reminder/intro sections sit first).
      var head = String(summary).slice(0, 1400);
      var sentences = head.split(/[\n。！？!?]+/);
      for (var i = 0; i < sentences.length; i++) {
        var s = sentences[i]
          .replace(/^\s*#{3,5}\s*/, "")
          .replace(/^\s*[【\[][^】\]]*[】\]]\s*/, "")   // strip a leading 【…】 tag
          .replace(/^[\s\-*>]+/, "")
          .trim();
        if (!this._TOPIC_LEAD.test(s)) continue;
        if (this._LOGISTICS.test(s)) continue;
        if (!this._TOPIC_VERB.test(s)) continue;
        // Drop the "本节课…" lead-in (incl. "的核心问题是/的主题是") to get
        // the core phrase.
        var core = s.replace(this._TOPIC_LEAD, "")
          .replace(/^(的?(核心问题|主题|重点|主要内容|核心)?(是|为))?[：:，,、\s]*/, "")
          .trim();
        var out = (core.length >= 4 ? core : s);
        return out.length > 42 ? out.slice(0, 42) + "…" : out;
      }
      return "";
    },
    // Generic section labels that precede the real topic ("课程导入：拉美概况"
    // → "拉美概况").  Stripped only when followed by a separator and some real
    // content, so a heading that is *just* "导论" stays intact.
    _SECTION_LABEL: /^(课程导入|课程导论|课程概述|课程简介|本讲导入|本节导入|导论|导言|导入|引言|引子|绪论|概述|概论|总论|简介|前言|背景介绍|开场白|开场|Introduction|Intro|Overview)\s*[：:、.．·\-—]\s*(.+)$/i,
    _stripSectionLabel(h) {
      var m = h.match(this._SECTION_LABEL);
      if (m && m[2].trim().length >= 3) return m[2].trim();
      return h;
    },
    _firstSummaryHeading(summary) {
      if (!summary) return "";
      var lines = String(summary).split(/\r?\n/);
      for (var i = 0; i < lines.length; i++) {
        var m = lines[i].match(/^\s*#{3,5}\s+(.+?)\s*#*\s*$/);
        if (!m) continue;
        var h = m[1].trim().replace(/^[【\[]\s*|\s*[】\]]$/g, "");
        if (/课程事项提醒|Course Reminders/.test(h)) continue;
        h = this._stripSectionLabel(h);
        return h.length > 42 ? h.slice(0, 42) + "…" : h;
      }
      return "";
    },
    // detail mode: heading outline (TOC) parsed from the summary markdown
    get fpOutline() {
      // Parse from the version currently shown (so the outline tracks version
      // switches and its heading order matches the rendered body).
      var s = this.currentLecture ? this._summaryTextFor(this.currentLecture) : "";
      if (!s) return [];
      var out = [], lines = String(s).split(/\r?\n/), idx = 0;
      for (var i = 0; i < lines.length; i++) {
        var m = lines[i].match(/^\s*(#{3,5})\s+(.+?)\s*#*\s*$/);
        if (!m) continue;
        out.push({
          level: m[1].length,                     // 3,4,5
          text: m[2].trim().replace(/^[【\[]\s*|\s*[】\]]$/g, ""),
          idx: idx++,
        });
      }
      return out;
    },
    fpScrollToHeading(idx) {
      var self = this;
      this.detailView = "summary";
      this.$nextTick(function () {
        var root = self.$refs && self.$refs.summaryBody;
        if (!root) return;
        var els = root.querySelectorAll("h3, h4, h5");
        if (els[idx]) els[idx].scrollIntoView({ behavior: "smooth", block: "start" });
      });
    },
    // Go up one level in the hierarchy (detail -> lectures -> courses)
    get fpCanGoUp() { return this.view === "lectures" || this.view === "detail"; },
    fpGoUp() {
      if (this.view === "detail") {
        var cid = this.currentLecture && this.currentLecture.course_id;
        if (cid) this.navigate("lectures", { courseId: cid });
        else this.navigate("courses");
      } else if (this.view === "lectures") {
        this.navigate("courses");
      }
    },

    // ── AI-generated lecture titles ────────────────────────────────────
    async loadTitles() {
      var creds = _loadCreds();
      if (!creds?.token || !this.repoOwner || !this.repoName) return;
      try {
        var r = await ICS.github.getTitles(this.repoOwner, this.repoName, creds.token);
        this.titleMap = (r && r.map) || {};
        this.titleSha = r ? r.sha : null;
      } catch (e) {
        console.warn("loadTitles failed:", e && e.message);
      }
    },
    // The LLM config used by 课程问答 (course Q&A) — stored client-side, so we
    // can generate titles directly in the browser, no cloud round-trip.
    _agentLLMConfig() {
      var c = (this.agent && this.agent.config) ? this.agent.config : null;
      if (!c || !c.url || !c.model) {
        try { c = JSON.parse(localStorage.getItem("ics_agent_config") || "null"); } catch (e) { c = null; }
      }
      if (!c || !c.url || !c.model) return null;
      if (c.provider !== "custom" && !c.apiKey) return null;   // need a key
      return c;
    },
    // Direct browser chat call (system + user) to the 课程问答 model.
    async _llmChat(config, system, user, maxTokens, opts) {
      opts = opts || {};
      var base = String(config.url || "").trim().replace(/\/+$/, "");
      var url = base.endsWith("/chat/completions") ? base : base + "/chat/completions";
      var limitKey = config.provider === "openai" ? "max_completion_tokens" : "max_tokens";
      var messages = [];
      if (system) messages.push({ role: "system", content: system });
      messages.push({ role: "user", content: user });
      var body = { model: config.model, messages: messages, stream: false };
      body[limitKey] = maxTokens || 200;
      // deepseek sometimes returns empty `content` on short calls when reasoning
      // is on, so thinking is disabled by default. But for the full re-summary we
      // WANT reasoning on (it's what the backend does — it cleans misheard terms
      // / 同音字 and distills instead of dumping raw text): callers pass
      // opts.thinking === true to keep it enabled.
      if (config.provider === "deepseek" && !opts.thinking) body.thinking = { type: "disabled" };
      var res = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", ...(config.apiKey ? { Authorization: "Bearer " + config.apiKey } : {}) },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) throw new Error("API key 被拒绝（401/403）");
        throw new Error("模型返回 HTTP " + res.status);
      }
      var data = await res.json();
      var msg = data && data.choices && data.choices[0] && data.choices[0].message;
      return (msg && msg.content ? String(msg.content) : "").trim();
    },
    _llmComplete(config, prompt, maxTokens) {
      return this._llmChat(config, null, prompt, maxTokens);
    },

    // ── On-demand re-summary (client-side flash) ──────────────────────
    // The main summary (data branch) is 1:4 by default.  This lets the
    // reader regenerate a SHORTER (or longer) version on demand without
    // touching the original — toggled in the detail view.
    // Full parity with the backend SYSTEM_PROMPT (src/ai/summarizer.py): the
    // condensed version dropped the 同音字学术修复 rule, the style example and
    // the input-format/PPT-noise guidance, which is why client re-summaries came
    // out longer-but-dirtier (uncleaned ASR homophones, list-dumping). Keep this
    // mirrored with the backend; the per-level `extra` (appended in doResummary)
    // is what overrides the 详略/length for 简略/标准/更详细.
    _RESUMMARY_BASE:
`你是一个专业的课程助教。你的任务是根据用户提供的课程录音文本（逐字稿）和可能附带的 PPT 文字识别内容，整理成用于学生自学和期末复习的详细笔记。
0. **首要规则——笔记语言必须与授课语言一致（最高优先级，凌驾于下方一切中文示例与措辞之上）**：老师主要用英文授课就全程用英文写笔记（标题与正文都用英文），老师主要用中文授课就用中文。本提示词本身用中文书写，只是说明要求，绝不代表笔记要用中文；用户消息开头若有语言指令，以其为准。
1. **直接输出**：不要包含任何"好的""没问题""以下是总结"等客套话，不要输出全局课程名称大标题（由系统自动生成），直接开始总结即可。
2. **文本清洗**：语言必须通顺、逻辑清晰，严格去除口语化表达、重复句和无意义的录音识别错误等。内容可能被识别成同音字，需要通过学术语境修复——把人名、术语、文献名、专有名词的谐音错字还原成正确写法（例如"马克主任"→"马克垚"、"申典改革"→"申命记改革"），不要原样保留听错的词。
2.1 **客观笔记体与知识归属（极重要）**：整理成一份客观、凝练的学术笔记（像教科书章节、或自己精读后做的笔记），而不是对讲课过程的转述或课堂实录。严禁任何叙述授课过程的措辞——不要出现"老师/教师/讲者/主讲人说（强调/提到/追问/指出/总结）""课堂讨论认为""课上提到""本次课/这节课讲了""接下来""我们"等以授课者或课堂为主语的表达；把"老师说A是B"直接写成"A是B"。观点、理论、案例要归属到其真正的提出者——具体的学者、作者、流派或理论名称，而不是归于"老师"或"课堂"。
2.2 **课堂汇报与老师总结的结构化区分（重要）**：第 2.1 条只针对老师的讲授。若本节包含学生的课堂汇报/小组汇报/展示，用一个三级标题 ### 学生汇报 作为总起（英文课：### Student Presentations），其下每一场汇报用四级标题依次编号：#### 汇报一：汇报人[姓名或小组]——[主题]、#### 汇报二：…（判断不出姓名就只写"汇报一"并保留可辨识主题；英文课用 #### Presentation 1: [presenter] — [topic]），每场汇报下仍按客观笔记整理要点；若老师对汇报做了点评、总结或补充讲解/练习，另用三级标题 ### 老师总结与补充（英文课：### Instructor's Summary & Additions）单独呈现、正文照常展开，在逻辑上与学生汇报分开。这些标明发言者/环节的标题是 2.1 的例外，但各自正文仍遵守客观笔记体。
3. **格式严格**：
   - 必须使用 Markdown 格式排版。
   - 标题只允许使用三级及以下（### / #### / #####），禁止 # 和 ##。主干章节三级标题编号须与笔记语言一致：中文用「一、二、三……」（如 ### 一、…），英文用「I.、II.、III.……」（如 ### I. …），不要出现中文数字。
   - 不得使用超过两级的缩进和超过两级嵌套的 bullet point。
   - 尽可能用完整的段落来组织讲解，适量使用 bullet point，不得过度使用。
   - 合理使用加粗、列表、表格、分级标题、段首小标题等组织信息，确保结构清晰。
4. **公式规范**：所有数学公式或科学变量必须使用规范 LaTeX（行内 $...$，行间 $$...$$）。由于图床限制，LaTeX 公式中不要出现中文。
5. **忠于原文与详略得当**：总结必须有详有略，总体以详细风格为主；务必完整保留具体的推导步骤、案例、老师举的例子与类比、关键文献与核心概念，宁可详细不可遗漏要点；只去除口语冗余和识别错误，不要过度概括，也不要仅仅原文复述；禁止捏造录音中未提及的内容。本次整理的目标长度以下方级别说明与用户消息中给出的字数为准。
5.1 **按知识逻辑重构，而非按时间线复述（极重要）**：不要用"先讲…接着讲…""第2周…第3周…"这类流水账顺序复述，而要把整节课内容重新组织成条理清晰的知识结构，围绕核心概念、人物、理论或主题分层展开（除非内容本身就是有序的推导或流程）。可以合并、重排讲解顺序让逻辑更顺；涉及的具体文献、人名、日期、原文引用、比喻和案例都要保留并自然嵌入对应主题之下。目标是读者不听录音、只读这份笔记就能完整而深入地掌握本节知识。
5.2 **丰富、精准、讲透（极重要）**：关键术语首次出现时加粗并给出原文/外文对照（如"符号暴力（Symbolic Violence）"）；可枚举的规则、机制、分类用带编号的列表逐条展开；并列的多个案例、学派或互相对立的概念适合用 Markdown 表格对照呈现；语法记号、变量、公式一律用 LaTeX。对每个概念或案例都要讲透——给出定义、运作机制、相关学者的具体研究/例子及其结论、以及它的意义或启示，并尽量保留讲解中的精彩原文引用、比喻与关键细节，不要只罗列名词或点到为止。
6. 格外注意课程中是否提及作业、考试、签到、组队等关键事项，如有则用三级标题 ### 【课程事项提醒】标注在开头（英文课用 [Course Reminders]）。
7. **文风示例**：以下是关于"梯度下降"的【错误】与【正确】两种风格，请严格模仿后者。

【❌ 错误的风格】
### 梯度下降
**定义：**
- 梯度下降是一种优化算法
- 用于最小化损失函数
**核心步骤：**
- 计算梯度
- 更新参数
- 重复迭代

【✅ 正确的风格】
### 梯度下降
梯度下降是最小化损失函数 $L(\\theta)$ 的核心优化算法。其基本思想是沿着损失函数对参数 $\\theta$ 的梯度的反方向迭代更新，每一步的更新公式为 $\\theta \\leftarrow \\theta - \\eta \\nabla_\\theta L(\\theta)$，其中 $\\eta$ 称为学习率，控制每次更新的步长大小。
**学习率的选取至关重要**：若 $\\eta$ 过大，参数更新幅度过猛，损失函数可能在最优点附近震荡甚至发散；若 $\\eta$ 过小，收敛速度极慢。实践中通常通过学习率调度或自适应方法（如 Adam）来缓解。
根据每次更新时使用的样本量，梯度下降可分为三类：**批量梯度下降（BGD）** 每次使用全部训练数据，梯度估计准确但计算开销大；**随机梯度下降（SGD）** 每次仅用单个样本，更新频繁但噪声大；**小批量梯度下降（Mini-batch GD）** 折中两者，是深度学习中最常用的形式。

8. **输入材料格式**：你收到的输入通常是【音频转录（逐字稿）】，可能附带一段【PPT 文字】识别内容。PPT 文字是真实的板书/课件内容，比音频识别更可靠；遇到音频识别错的术语（同音字、专有名词、人名、文献名），优先以 PPT 文字为准修正，但 PPT 也可能有 OCR 错误。由于平台以屏幕截图方式记录 PPT，OCR 文本可能混入无关网页、导航栏、桌面或系统界面等噪音，这些噪音不得用于课程内容的总结。请自然地融合转写与 PPT 的知识，不要退化为按 PPT 页码或时间先后的罗列，也不用说明哪些来自转写、哪些来自 PPT。
9. **语言自适应（重要）**：笔记主体语言必须与老师主要授课语言一致（忽略零星夹杂的其他语言词汇）：中文授课→中文笔记并保留核心外文术语、提醒标题用【课程事项提醒】；英文授课→全程英文（含标题与正文）、提醒标题用 [Course Reminders]；其他语言授课→以该授课语言撰写并保留核心外文术语。
10. **外语/小语种抗乱码与 PPT 优先**：对于外语或语音课（西班牙语、法语、泰语等），若音频转写出现被强行音译的无意义乱码、中文谐音或错乱字符，必须果断丢弃；所有外文字母、重音符号、音标、拼写及例句严格以 PPT OCR 文本为准，结合讲解整理。
直接开始，不要任何客套话，也不要输出课程名大标题。
`,
    _RESUMMARY_LEVELS: {
      standard: { label: "原结构（约1:4）", ratio: 4,
                  extra: "本次保持与首次整理一致的标准详略：总体偏详细、约为原文的 1/4，各部分完整展开，不额外压缩或扩写。" },
      detailed: { label: "更详细（约1:2.5）", ratio: 2.5,
                  extra: "本次做成最完整的一档笔记，尽量详尽、身临其境：凡录音中真实出现的概念都尽量讲透——给出定义、运作机制、相关学者的研究或例子及其结论与意义；老师举的每一个例子与类比、每一处原文引用、推导的每一步、重要的师生问答与论证来龙去脉都要保留，不要合并省略。在忠于原文的前提下充分展开，但绝不为凑长度而编造或注水录音中没有的内容——宁可如实呈现，也不堆砌空话。目标长度约为录音稿的 1/2.5。" },
      brief:    { label: "简略（约1:8）", ratio: 8,
                  extra: "本次要更简洁：只保留核心结论、主干框架与关键要点，略去展开细节，目标长度约为录音稿的 1/8。" },
    },
    _resummaryKey(subId) { return "ics_resummary_" + subId; },
    loadResummary(subId) {
      if (!subId) return;
      if (this._resummaryCache[subId]) return;
      try {
        var raw = localStorage.getItem(this._resummaryKey(subId));
        if (raw) this._resummaryCache[subId] = JSON.parse(raw);
      } catch (e) { /* ignore */ }
    },
    hasResummary(subId) {
      var r = this._resummaryCache[subId];
      return !!(r && r.text);
    },
    resummaryText(subId) {
      var r = this._resummaryCache[subId];
      return (r && r.text) || "";
    },
    resummaryMeta(subId) {
      var r = this._resummaryCache[subId];
      if (!r) return "";
      var lv = (this._RESUMMARY_LEVELS[r.level] || {}).label || r.level || "";
      return lv + " · " + (r.model || "");
    },
    // ── Summary version history (per sub_id) ───────────────────────────
    // SERVER versions are the source of truth: the backend keeps every prior
    // generation (first run + each re-summary) in lectures.summary_history,
    // plus the current lectures.summary. We read those directly (deterministic,
    // real generation timestamps) and merge in any CLIENT re-summaries kept in
    // localStorage. Deleting hides a version into a 15-day recycle bin; for a
    // server version "purge" just hides it permanently (its text stays safe in
    // the DB). This replaces the old capture-on-view approach, which produced
    // duplicate/inconsistent "服务器版本" entries with capture-time stamps.
    _SUMVER_TTL_DAYS: 15,
    _sumverKey(subId) { return "ics_sumver_" + subId; },          // legacy (read-only, for migration)
    _sumverTrashKey(subId) { return "ics_sumver_trash_" + subId; }, // legacy
    _svClientKey(subId) { return "ics_sv2_client_" + subId; },
    _svTrashKey(subId) { return "ics_sv2_trash_" + subId; },
    _svPurgedKey(subId) { return "ics_sv2_purged_" + subId; },
    // The version the user pinned as "current" for this lecture. Persisted so
    // the page keeps showing the chosen version (in the list card AND the
    // detail view) instead of always jumping to the newest generation. Absent
    // = follow the latest version.
    _svActiveKey(subId) { return "ics_sv2_active_" + subId; },
    _sumverId() { return "v" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); },
    // Stable id for a server version, derived from its text (djb2) so the same
    // generation keeps the same id across reloads — that's how delete/purge
    // persist against versions that are rebuilt from the DB each time.
    _svHash(s) {
      var h = 5381, str = String(s == null ? "" : s);
      for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
      return (h >>> 0).toString(36);
    },
    // Build the authoritative server-side versions for a lecture: prior
    // generations (oldest→newest) from summary_history, then the current one.
    _serverVersions(lec) {
      if (!lec) return [];
      var out = [], seen = {}, self = this;
      var add = function (text, model, at) {
        text = (text == null ? "" : String(text)).trim();
        if (!text) return;
        var id = "srv:" + self._svHash(text);
        if (seen[id]) return;              // dedupe identical generations
        seen[id] = true;
        out.push({ id: id, text: text, label: "服务器版本（约1:4）",
                   model: model || "server", at: at || "", source: "srv" });
      };
      var hist = [];
      if (lec.summary_history) {
        try { var p = JSON.parse(lec.summary_history); if (Array.isArray(p)) hist = p; } catch (e) {}
      }
      hist.forEach(function (h) { add(h && h.text, h && h.model, h && h.at); });
      add(lec.summary, lec.summary_model, lec.summarized_at || lec.processed_at);
      return out;
    },
    // Recompute sumver.list = (server versions) + (client re-summaries), minus
    // anything in the recycle bin or permanently purged, sorted oldest→newest.
    _rebuildSumverList() {
      var sv = this.sumver;
      var trashIds = {}; (sv.trash || []).forEach(function (v) { trashIds[v.id] = true; });
      var purged = {}; (sv._purged || []).forEach(function (id) { purged[id] = true; });
      var server = this._serverVersions(this.currentLecture).filter(function (v) {
        return !trashIds[v.id] && !purged[v.id];
      });
      var client = (sv._client || []).filter(function (v) { return !trashIds[v.id]; });
      var all = server.concat(client);
      all.sort(function (a, b) { return (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0); });
      sv.list = all;
    },
    // Persist (or clear) the pinned-version id for a lecture.
    _persistActive(subId, id) {
      try {
        if (id) localStorage.setItem(this._svActiveKey(String(subId)), id);
        else localStorage.removeItem(this._svActiveKey(String(subId)));
      } catch (e) {}
    },
    // Build the visible version list (oldest→newest) for ANY lecture, reading
    // client / trash / purged straight from localStorage — a pure variant of
    // _rebuildSumverList that doesn't touch this.sumver, so the list card can
    // resolve a lecture's pinned version without opening it. _persistSumver
    // keeps localStorage in sync for the open lecture, so both stay consistent.
    _versionsFor(lec) {
      if (!lec) return [];
      var subId = String(lec.sub_id);
      var client = [], trash = [], purged = [];
      try { client = JSON.parse(localStorage.getItem(this._svClientKey(subId)) || "[]") || []; } catch (e) {}
      try { trash = JSON.parse(localStorage.getItem(this._svTrashKey(subId)) || "[]") || []; } catch (e) {}
      try { purged = JSON.parse(localStorage.getItem(this._svPurgedKey(subId)) || "[]") || []; } catch (e) {}
      if (!Array.isArray(client)) client = [];
      if (!Array.isArray(trash)) trash = [];
      if (!Array.isArray(purged)) purged = [];
      var trashIds = {}; trash.forEach(function (v) { trashIds[v.id] = true; });
      var purgedIds = {}; purged.forEach(function (id) { purgedIds[id] = true; });
      var server = this._serverVersions(lec).filter(function (v) {
        return !trashIds[v.id] && !purgedIds[v.id];
      });
      var cli = client.filter(function (v) { return !trashIds[v.id]; });
      var all = server.concat(cli);
      all.sort(function (a, b) { return (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0); });
      return all;
    },
    // The version a lecture should display: the pinned one if still present,
    // else the latest. Null only when the lecture has no versions at all.
    _activeVersionFor(lec) {
      var list = this._versionsFor(lec);
      if (!list.length) return null;
      var id = null;
      try { id = localStorage.getItem(this._svActiveKey(String(lec.sub_id))); } catch (e) {}
      if (id) {
        var v = list.find(function (x) { return x.id === id; });
        if (v) return v;
      }
      return list[list.length - 1];
    },
    // Resolved display text for a lecture's summary, honouring the pinned
    // version. Fast path: when the lecture has no version overrides at all
    // (no pin, no client re-summaries, no trash/purge), it's just lec.summary.
    activeSummary(lec) {
      if (!lec) return "";
      var subId = String(lec.sub_id), hasOverride = false;
      try {
        hasOverride = !!(localStorage.getItem(this._svActiveKey(subId))
          || localStorage.getItem(this._svClientKey(subId))
          || localStorage.getItem(this._svTrashKey(subId))
          || localStorage.getItem(this._svPurgedKey(subId)));
      } catch (e) {}
      if (!hasOverride) return lec.summary || "";
      var v = this._activeVersionFor(lec);
      return v ? (v.text || "") : (lec.summary || "");
    },
    // Restore the pinned version for the open lecture; fall back to latest (and
    // drop a stale pin that no longer matches any surviving version).
    _restoreActive(subId) {
      var id = null;
      try { id = localStorage.getItem(this._svActiveKey(String(subId))); } catch (e) {}
      if (id && this.sumver.list.some(function (v) { return v.id === id; })) {
        this.sumver.selectedId = id;
      } else {
        if (id) this._persistActive(subId, null);
        this._selectLatest();
      }
    },
    _loadSumver(subId) {
      subId = String(subId);
      var client = [], trash = [], purged = [];
      try { client = JSON.parse(localStorage.getItem(this._svClientKey(subId)) || "[]") || []; } catch (e) {}
      try { trash = JSON.parse(localStorage.getItem(this._svTrashKey(subId)) || "[]") || []; } catch (e) {}
      try { purged = JSON.parse(localStorage.getItem(this._svPurgedKey(subId)) || "[]") || []; } catch (e) {}
      if (!Array.isArray(client)) client = [];
      if (!Array.isArray(trash)) trash = [];
      if (!Array.isArray(purged)) purged = [];
      this._migrateLegacySumver(subId, client, trash);
      // Prune recycle-bin entries past the retention window: a client entry
      // just vanishes; a server entry becomes permanently hidden (its text is
      // still safe in the DB) so it doesn't silently reappear.
      var now = Date.now(), ttl = this._SUMVER_TTL_DAYS * 86400000, keep = [];
      trash.forEach(function (v) {
        if (now - Date.parse(v.deletedAt || 0) < ttl) { keep.push(v); return; }
        if (v.source === "srv" && purged.indexOf(v.id) < 0) purged.push(v.id);
      });
      trash = keep;
      this.sumver = { list: [], trash: trash, selectedId: null, showTrash: false,
                      showPanel: false, loaded: subId, _client: client, _purged: purged };
      this._rebuildSumverList();
      this._persistSumver(subId);
      this._restoreActive(subId);
    },
    // One-time import of the old capture-on-view stores into the new model:
    // keep client re-summaries, drop the old db-captured entries (now sourced
    // from the DB), carry trashed items over, then delete the legacy keys.
    _migrateLegacySumver(subId, client, trash) {
      var self = this;
      try {
        var oldList = JSON.parse(localStorage.getItem(this._sumverKey(subId)) || "[]");
        if (Array.isArray(oldList)) oldList.forEach(function (v) {
          if (v && v.source === "client" && v.text &&
              !client.some(function (c) { return (c.text || "").trim() === v.text.trim(); })) {
            client.push({ id: v.id || self._sumverId(), text: v.text, label: v.label || "新版",
              model: v.model || "", at: v.at || new Date().toISOString(), source: "client" });
          }
        });
      } catch (e) {}
      try {
        var oldTrash = JSON.parse(localStorage.getItem(this._sumverTrashKey(subId)) || "[]");
        if (Array.isArray(oldTrash)) oldTrash.forEach(function (v) {
          if (!v || !v.text || !v.deletedAt) return;
          var src = v.source === "client" ? "client" : "srv";
          var id = src === "client" ? (v.id || self._sumverId()) : ("srv:" + self._svHash(v.text));
          if (!trash.some(function (t) { return t.id === id; })) {
            trash.push({ id: id, text: v.text, label: v.label || "版本", model: v.model || "",
              at: v.at || "", deletedAt: v.deletedAt, source: src });
          }
        });
      } catch (e) {}
      try {
        var legRaw = localStorage.getItem(this._resummaryKey(subId));
        if (legRaw) {
          var leg = JSON.parse(legRaw);
          if (leg && leg.text && !client.some(function (c) { return (c.text || "").trim() === String(leg.text).trim(); })) {
            client.push({ id: this._sumverId(), text: leg.text,
              label: (this._RESUMMARY_LEVELS[leg.level] || {}).label || "新版",
              model: leg.model || "", at: leg.at || new Date().toISOString(), source: "client" });
          }
        }
      } catch (e) {}
      try {
        localStorage.removeItem(this._sumverKey(subId));
        localStorage.removeItem(this._sumverTrashKey(subId));
        localStorage.removeItem(this._resummaryKey(subId));
      } catch (e) {}
    },
    _persistSumver(subId) {
      subId = String(subId);
      try {
        localStorage.setItem(this._svClientKey(subId), JSON.stringify(this.sumver._client || []));
        localStorage.setItem(this._svTrashKey(subId), JSON.stringify(this.sumver.trash || []));
        localStorage.setItem(this._svPurgedKey(subId), JSON.stringify(this.sumver._purged || []));
      } catch (e) { this._toast("本地保存失败（存储空间可能不足）", "error"); }
    },
    _selectLatest() {
      var l = this.sumver.list;
      this.sumver.selectedId = l.length ? l[l.length - 1].id : null;
    },
    sumverSelected() {
      var l = this.sumver.list, id = this.sumver.selectedId;
      return l.find(function (v) { return v.id === id; }) || l[l.length - 1] || null;
    },
    selectSumver(id) {
      this.sumver.selectedId = id;
      // Pin the choice so the list card + detail view keep showing it, even if
      // a newer version is generated later.
      if (this.currentLecture) this._persistActive(String(this.currentLecture.sub_id), id);
      this._renderSummarySoon();
    },
    deleteSumver(id) {
      var v = this.sumver.list.find(function (x) { return x.id === id; });
      if (!v) return;
      this.sumver.trash.unshift({ id: v.id, text: v.text, label: v.label, model: v.model,
        at: v.at, source: v.source, deletedAt: new Date().toISOString() });
      if (v.source === "client") {
        this.sumver._client = (this.sumver._client || []).filter(function (c) { return c.id !== id; });
      }
      this._rebuildSumverList();
      if (this.sumver.selectedId === id) {
        // The pinned version was just trashed: drop the pin and follow latest.
        this._persistActive(String(this.currentLecture.sub_id), null);
        this._selectLatest();
      }
      this._persistSumver(String(this.currentLecture.sub_id));
      this._renderSummarySoon();
      this._toast("已移入回收站（15 天内可恢复）", "success");
    },
    restoreSumver(id) {
      var t = this.sumver.trash, i = t.findIndex(function (v) { return v.id === id; });
      if (i < 0) return;
      var v = t[i];
      t.splice(i, 1);
      if (v.source === "client") {
        this.sumver._client = this.sumver._client || [];
        this.sumver._client.push({ id: v.id, text: v.text, label: v.label, model: v.model, at: v.at, source: "client" });
      }
      // Server versions reappear on rebuild once out of trash; clear any purge.
      this.sumver._purged = (this.sumver._purged || []).filter(function (p) { return p !== id; });
      this._rebuildSumverList();
      this.sumver.selectedId = id;
      this._persistActive(String(this.currentLecture.sub_id), id);
      this._persistSumver(String(this.currentLecture.sub_id));
      this._renderSummarySoon();
      this._toast("已恢复该版本", "success");
    },
    purgeSumver(id) {
      var v = this.sumver.trash.find(function (x) { return x.id === id; });
      this.sumver.trash = this.sumver.trash.filter(function (x) { return x.id !== id; });
      if (v && v.source === "srv") {
        this.sumver._purged = this.sumver._purged || [];
        if (this.sumver._purged.indexOf(id) < 0) this.sumver._purged.push(id);
      }
      this._rebuildSumverList();
      this._persistSumver(String(this.currentLecture.sub_id));
    },
    sumverDaysLeft(item) {
      var ms = this._SUMVER_TTL_DAYS * 86400000 - (Date.now() - Date.parse(item.deletedAt || 0));
      return Math.max(0, Math.ceil(ms / 86400000));
    },
    // Rough dominant-script detection: 'en' when the Latin alphabet clearly
    // dominates (English-taught course, even with a few stray Chinese chars),
    // else 'zh'. Mirrors the backend so client re-summaries match the lecture
    // language instead of defaulting to Chinese.
    _detectLang(text) {
      if (!text) return "zh";
      var cjk = 0, latin = 0;
      for (var i = 0; i < text.length; i++) {
        var o = text.charCodeAt(i);
        if ((o >= 0x4e00 && o <= 0x9fff) || (o >= 0x3400 && o <= 0x4dbf)) cjk++;
        else if ((o >= 97 && o <= 122) || (o >= 65 && o <= 90)) latin++;
      }
      var total = cjk + latin;
      if (!total) return "zh";
      return (cjk / total) < 0.12 ? "en" : "zh";
    },
    // What a lecture's summary was built from, as a stable source key:
    //   'asr'  — video speech recognition (真·转录, incl. local Whisper)
    //   'official' — platform official subtitles (stored in transcript too)
    //   'ppt'  — PPT OCR only (no transcript / no subtitle)
    //   ''     — nothing (no content)
    // Priority 转录 > 官方字幕 > 课件OCR.  Prefers the persistent
    // transcript_source column; falls back (for rows not yet backfilled by the
    // backend) to the old summary_model "(官方字幕)" suffix, then to whether a
    // transcript / PPT exists — mirroring the backend backfill.
    _lecSource(lec) {
      if (!lec) return "";
      var src = String(lec.transcript_source || "").trim();
      if (src === "official") return "official";
      if (src === "asr" || src === "whisper") return "asr";
      var hasTx = (lec.has_transcript != null)
        ? !!lec.has_transcript
        : !!(lec.transcript && String(lec.transcript).trim());
      if (!src) {
        if ((lec.summary_model || "").indexOf("官方字幕") >= 0) return "official";
        if (hasTx) return "asr";
      }
      var hasPpt = (lec.has_ocr != null)
        ? !!lec.has_ocr
        : ((this.currentPptPages || []).length > 0);
      if (!hasTx && hasPpt) return "ppt";
      return hasTx ? "asr" : "";
    },
    // Whether the current lecture can be re-summarized in the browser — true
    // when there's a transcript OR OCR'd PPT pages to summarize from. Lets the
    // 重新整理 control show for PPT-only lectures (empty transcript), matching
    // the backend RESUMMARIZE path.
    _canResummarize() {
      var lec = this.currentLecture;
      if (!lec) return false;
      return !!((lec.transcript && String(lec.transcript).trim())
                || (this.currentPptPages || []).length);
    },
    // Badge {label, cls} for a source key; null when there's no source.
    _sourceBadge(lec) {
      var map = {
        asr:      { label: "转录",     cls: "badge-asr" },
        official: { label: "官方字幕", cls: "badge-official" },
        ppt:      { label: "课件OCR",  cls: "badge-ppt" },
      };
      return map[this._lecSource(lec)] || null;
    },
    // Format an ISO timestamp as Beijing time, regardless of the viewer's own
    // timezone. Backend times (datetime.now().isoformat() on GitHub Actions) are
    // UTC but written without a 'Z'; treat a timezone-less string as UTC so it
    // isn't misread as local. Client-generated times already carry 'Z'.
    _fmtTime(iso) {
      if (!iso) return "";
      var s = String(iso);
      if (!/[zZ]|[+-]\d\d:?\d\d$/.test(s)) s = s.replace(" ", "T") + "Z";
      var d = new Date(s);
      if (isNaN(d.getTime())) return String(iso);
      try {
        return d.toLocaleString("zh-CN", {
          timeZone: "Asia/Shanghai", hour12: false,
          year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit",
        });
      } catch (e) { return d.toLocaleString(); }
    },
    _renderSummarySoon() {
      this.$nextTick(function () {
        var el = this.$refs && this.$refs.summaryBody;
        if (el) this.activateKaTeX(el);
      }.bind(this));
    },
    // The text the detail view should render: the selected version, else the
    // latest, else the raw server summary.
    detailSummaryText() {
      var lec = this.currentLecture;
      if (!lec) return "";
      // Only use the version box when it has been loaded for this lecture.
      // Otherwise (e.g. mid-navigation) fall back to the raw server summary.
      if (this.sumver.loaded === String(lec.sub_id)) {
        var v = this.sumverSelected();
        if (v) return v.text || "";
      }
      return lec.summary || "";
    },
    // The summary text that downstream consumers (outline panel, Markdown /
    // PDF export) should use for a given lecture: the version currently being
    // viewed when it's the open lecture, else its stored server summary. Keeps
    // "what you see" consistent across the body, outline and exports; batch
    // exports of other lectures still use their server summary.
    _summaryTextFor(lec) {
      if (lec && this.currentLecture
          && String(lec.sub_id) === String(this.currentLecture.sub_id)
          && this.sumver.loaded === String(lec.sub_id)) {
        return this.detailSummaryText() || lec.summary || "";
      }
      // Any other lecture: honour its pinned version (export / outline stay
      // consistent with what the list card shows).
      return this.activeSummary(lec);
    },
    async doResummary() {
      var lec = this.currentLecture;
      if (!lec) return;
      var subId = String(lec.sub_id);
      var config = this._agentLLMConfig();
      if (!config) {
        this._toast("请先在『课程问答』里配置模型并勾选「记住 API key」", "error");
        return;
      }
      var transcript = lec.transcript || "";
      // PPT OCR text — the same secondary source the backend uses. Allow a
      // re-summary from PPT alone when there's no transcript (empty-ASR /
      // PPT-only lectures), mirroring the backend RESUMMARIZE path.
      var pptText = "";
      try {
        var pages = ICS.db.getPptPages(subId) || [];
        pptText = pages.map(function (p) { return p.text; }).filter(Boolean).join("\n");
      } catch (e) { /* no ppt */ }
      if (!transcript.trim() && !pptText.trim()) {
        this._toast("本节既没有逐字稿也没有课件，无法重新整理", "error"); return;
      }
      var lv = this._RESUMMARY_LEVELS[this.resummary.level];
      if (!lv) return;
      this.resummary.busy = true;
      try {
        var hasTx = !!transcript.trim();
        var system = this._RESUMMARY_BASE + lv.extra;
        // Build from transcript + PPT when both exist; from PPT alone otherwise.
        var body = hasTx
          ? (transcript + (pptText ? ("\n\n【PPT 文字】\n" + pptText) : ""))
          : pptText;
        var target = Math.round(body.length / lv.ratio);
        var user;
        if (this._detectLang(hasTx ? transcript : pptText) === "en") {
          // English-taught course: anchor the output language to English so the
          // all-Chinese base prompt doesn't force Chinese notes.
          user = "IMPORTANT — LANGUAGE: This lecture is taught in English. Write the "
            + "ENTIRE note in English (every heading and all body text), NOT Chinese. "
            + "Use \"I.\", \"II.\", \"III.\" … for top-level headings (not 一、二、三). "
            + "Put any homework/exam/attendance notes under \"[Course Reminders]\".\n\n"
            + (hasTx ? "Transcript" : "Lecture slides (PPT OCR)")
            // target is a CHARACTER count (body.length / ratio); label it as
            // characters, not words — English words average ~6 chars, so "words"
            // would ask for ~6x too much (longer than the input).
            + " of the course \"" + (lec.course_title || "") + "\" (aim for about "
            + target + " characters, ~" + Math.max(1, Math.round(target / 6)) + " words):\n\n" + body;
        } else {
          user = "课程《" + (lec.course_title || "") + "》的"
            + (hasTx ? "录音文本" : "课件（PPT）文字")
            + "（目标约 " + target + " 字）：\n\n" + body;
        }
        // Keep reasoning ON (matches the backend first-run) so the model cleans
        // misheard terms and distills instead of dumping. If deepseek returns
        // empty content with thinking on, fall back once to the no-thinking path.
        var out = await this._llmChat(config, system, user, 60000, { thinking: true });
        if (!out || !out.trim()) out = await this._llmChat(config, system, user, 60000);
        if (!out || !out.trim()) throw new Error("模型返回空内容");
        // Record every generation as a version: compare them, pick a favourite,
        // and delete the worse ones into the 15-day recycle bin.
        if (this.sumver.loaded !== subId) this._loadSumver(subId);
        var ver = { id: this._sumverId(), text: out.trim(), label: lv.label,
                    model: (config.provider || "") + ":" + (config.model || ""),
                    at: new Date().toISOString(), source: "client" };
        this.sumver._client = this.sumver._client || [];
        this.sumver._client.push(ver);
        this._rebuildSumverList();
        this.sumver.selectedId = ver.id;
        this._persistActive(subId, ver.id);
        this._persistSumver(subId);
        // A re-summary counts as an update: bump the course's "ago" (persisted,
        // so it survives reloads and floats the course to the top).
        this._touchCourse((this.currentCourse && this.currentCourse.course_id) || lec.course_id);
        this._toast("已生成「" + lv.label + "」并加入版本记录，可在上方挑选或删除", "success");
        this._renderSummarySoon();
      } catch (e) {
        this._toast(e?.message || "重新整理失败", "error");
      } finally {
        this.resummary.busy = false;
      }
    },
    _TITLE_PROMPT:
      "下面是一节课的学习笔记。请用一句话概括这节课的主题，作为目录标题。\n" +
      "要求：不超过20个汉字（若笔记以英文为主，则用英文、不超过8个单词）；" +
      "只输出标题本身，不要引号、书名号、句号或任何解释说明。\n\n笔记：\n",
    _cleanAiTitle(raw) {
      if (!raw || !raw.trim()) return "";
      var line = raw.trim().split(/\r?\n/)[0].trim();
      line = line.replace(/^[“”"'《》\s]+|[“”"'《》\s]+$/g, "").replace(/[。.]+$/, "").trim();
      return line.slice(0, 40);
    },
    async _saveTitle(subId, entry) {
      // Persist to titles.json on the meta branch (so it syncs + survives
      // reloads).  Re-reads first so a concurrent write isn't clobbered.
      var creds = _loadCreds();
      if (!creds?.token || !this.repoOwner || !this.repoName) return;
      var owner = this.repoOwner, repo = this.repoName, token = creds.token;
      var cur = await ICS.github.getTitles(owner, repo, token);
      var map = (cur && cur.map) || {};
      map[String(subId)] = entry;
      this.titleSha = await ICS.github.putTitles(owner, repo, token, map, cur ? cur.sha : null);
      this.titleMap = map;
    },
    async generateTitle(subId) {
      subId = String(subId);
      if (this.titleBusy[subId]) return;
      // Use the client-side 课程问答 LLM — direct browser call, no cloud.
      var config = this._agentLLMConfig();
      if (!config) {
        this._toast("请先在『课程问答』里配置模型并勾选「记住 API key」", "error");
        return;
      }
      var lec = (this.lectures || []).find(function (l) { return String(l.sub_id) === subId; });
      var summary = (lec && lec.summary)
        || (this.currentLecture && String(this.currentLecture.sub_id) === subId ? this.currentLecture.summary : "")
        || "";
      if (!summary.trim()) { this._toast("本节暂无摘要，无法生成标题", "error"); return; }
      this.titleBusy[subId] = true;
      try {
        var raw = await this._llmComplete(config, this._TITLE_PROMPT + summary.slice(0, 4000), 200);
        var title = this._cleanAiTitle(raw);
        if (!title) throw new Error("模型未返回有效标题");
        var entry = { title: title, model: (config.provider || "") + ":" + (config.model || ""), generated_at: new Date().toISOString() };
        var merged = Object.assign({}, this.titleMap);
        merged[subId] = entry;
        this.titleMap = merged;
        this._toast("已生成：" + title, "success");
        // Persist to the meta branch (best-effort — title already shows).
        try { await this._saveTitle(subId, entry); }
        catch (e) { this._toast("已生成，但云端保存失败（刷新后可能需重生成）：" + (e && e.message || ""), "error"); }
      } catch (e) {
        this._toast(e?.message || "生成失败", "error");
      } finally {
        this.titleBusy[subId] = false;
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
      // Reflect the real workflow on/off state every time Settings opens,
      // so the daily-auto-track switch isn't stuck at its default (off)
      // after a reload. Silent-fails if not logged in / repo not set.
      this.loadAutoTrackSettings();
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
    // Courses the user has explicitly removed from the subscription column.
    // The auto-detect-upcoming logic in openSubscriptions must respect these,
    // otherwise an unfinished course the user deliberately dropped keeps
    // reappearing every time the view is opened.
    _subscriptionExcludedKey() {
      return _LS + "subExcluded:" + this.repoOwner.toLowerCase()
        + "/" + this.repoName.toLowerCase();
    },
    _loadExcludedIds() {
      try {
        var raw = JSON.parse(localStorage.getItem(this._subscriptionExcludedKey()) || "null");
        return new Set(Array.isArray(raw) ? raw.map(String) : []);
      } catch { return new Set(); }
    },
    _saveExcludedIds(set) {
      try {
        localStorage.setItem(this._subscriptionExcludedKey(), JSON.stringify(Array.from(set)));
      } catch {}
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
        // 自动识别未完结课程：课次标题或日期中存在 >= 今天的课次，自动加入跟踪。
        // 但跳过用户已明确移除的课程（excluded），否则移走后一返回又会被加回来。
        var excluded = this._loadExcludedIds();
        var today = new Date().toISOString().slice(0, 10);
        var localCourses = ICS.db.getCourses() || [];
        localCourses.forEach(function (c) {
          var cid = String(c.course_id);
          if (excluded.has(cid)) return;
          var lecs = ICS.db.getLectures(c.course_id) || [];
          var hasUpcoming = lecs.some(function (l) {
            var m = String(l.sub_title || l.date || "").match(/\d{4}-\d{2}-\d{2}/);
            return m && m[0] >= today;
          });
          if (hasUpcoming) idSet.add(cid);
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
      // Re-adding a course clears any prior explicit removal.
      var excluded = this._loadExcludedIds();
      for (var i = 0; i < selected.length; i++) {
        target.add(selected[i]);
        excluded.delete(String(selected[i]));
      }
      this._saveExcludedIds(excluded);
      this.subscribedIds = Array.from(target);
      this.subsSelMiddle = [];
      this._refreshSubscribedCache();
    },
    moveFromSubscribed() {
      if (this.subsLoading || this.subsStale || this.subsSaving) return;
      var target = new Set(this.subscribedIds.map(String));
      var selected = this.subsSelLeft;
      // Remember the removal so auto-detect-upcoming won't add it back.
      var excluded = this._loadExcludedIds();
      for (var i = 0; i < selected.length; i++) {
        target.delete(selected[i]);
        excluded.add(String(selected[i]));
      }
      this._saveExcludedIds(excluded);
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
        await ICS.github.setCourseIdsSecret(
          this.repoOwner, this.repoName, creds.token, savedIds
        );
        localStorage.setItem(this._subscriptionCacheKey(), JSON.stringify({
          ids: savedIds, updatedAt: new Date().toISOString(),
        }));
        this._toast("已加密保存 " + savedIds.length + " 门课到 COURSE_IDS Secret", "success");
      } catch (e) {
        this.subsError = e?.message || "保存到 Secrets 失败";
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
          this.singleRunIds, this.singleRunUseOfficial, null, this.singleRunMinorLang,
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
