/**
 * GitHub API client for reading/writing the encrypted database.
 *
 * Read:  api.github.com Git Data API — blobs via Accept: application/vnd.github.raw
 *        (binary, no base64 overhead), index/tree/commit via the JSON API.
 * Write: Git Data API (blobs → tree → commit → update ref) for large files
 */

window.ICS = window.ICS || {};

const _GH_API = "https://api.github.com";

function _ghHeaders(token) {
  return {
    Authorization: `token ${token}`,
    Accept: "application/vnd.github+json",
  };
}

// fetch() throws a TypeError ("Failed to fetch") when the request never reaches
// the server — a network-level failure, distinct from an HTTP error response
// (4xx/5xx, which resolve normally). This is common when the browser can't reach
// api.github.com: flaky networks, or GitHub being blocked/throttled (notably on
// mainland-China campus networks — the page itself loads from github.io, a
// different host that may be reachable while the API is not). Retry those a few
// times with backoff; return any HTTP response as-is for the caller to handle.
// On repeated network failure, throw a clear, actionable message instead of the
// cryptic "Failed to fetch".
async function _ghFetch(url, opts, tries) {
  tries = tries || 3;
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fetch(url, opts);
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) {
        await new Promise((r) => setTimeout(r, 600 * (i + 1)));
      }
    }
  }
  const err = new Error(
    "无法连接 GitHub 接口（api.github.com）。页面能打开说明不是网站本身的问题，"
    + "而是你的网络连不上 GitHub 的数据接口——常见于校园网/国内网络对 GitHub 的限制。"
    + "请检查网络或开启代理后点 Retry。（底层错误："
    + ((lastErr && lastErr.message) || lastErr) + "）"
  );
  err.isNetwork = true;
  throw err;
}

function _detectRepo() {
  const host = location.hostname;
  const path = location.pathname;
  if (host.endsWith(".github.io")) {
    const owner = host.replace(".github.io", "");
    const repo = path.split("/").filter(Boolean)[0];
    if (owner && repo) return { owner, repo };
  }
  return null;
}

async function _getLatestCommitSha(owner, repo, branch, token) {
  const res = await _ghFetch(
    `${_GH_API}/repos/${owner}/${repo}/git/ref/heads/${branch}`,
    { headers: _ghHeaders(token) }
  );
  if (res.status === 404) {
    throw new Error(`Branch '${branch}' not found. Has the workflow run at least once?`);
  }
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API error ${res.status}: ${body}`);
  }
  const data = await res.json();
  return data.object.sha;
}

async function _fetchBlobBytes(owner, repo, blobSha, token) {
  const res = await _ghFetch(
    `${_GH_API}/repos/${owner}/${repo}/git/blobs/${blobSha}`,
    {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github.raw",
      },
    }
  );
  if (!res.ok) throw new Error(`Failed to download blob ${blobSha}: ${res.status}`);
  const buffer = await res.arrayBuffer();
  return new Uint8Array(buffer);
}

async function _fetchShardManifest(owner, repo, branch, token) {
  // Walk the data branch tree to find icourse-index.enc + every shard file.
  // Returns:
  //   { commitSha, format: "sharded" | "legacy",
  //     index?: { sha, name },          // sharded only
  //     shards?: [{ name, sha, size }], // sharded only
  //     legacy?: { name, sha, compressed } }  // legacy only
  const commitSha = await _getLatestCommitSha(owner, repo, branch, token);

  const commitRes = await _ghFetch(
    `${_GH_API}/repos/${owner}/${repo}/git/commits/${commitSha}`,
    { headers: _ghHeaders(token) }
  );
  if (!commitRes.ok) throw new Error(`Failed to get commit: ${commitRes.status}`);
  const treeSha = (await commitRes.json()).tree.sha;

  const treeRes = await _ghFetch(
    `${_GH_API}/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`,
    { headers: _ghHeaders(token) }
  );
  if (!treeRes.ok) throw new Error(`Failed to get tree: ${treeRes.status}`);
  const tree = (await treeRes.json()).tree;

  const indexEntry = tree.find((e) => e.path === "data/icourse-index.enc");
  if (indexEntry) {
    const shards = tree
      .filter((e) => e.type === "blob" && e.path.startsWith("data/shards/"))
      .map((e) => ({
        name: e.path.slice("data/shards/".length),
        sha: e.sha,
        size: e.size,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      commitSha,
      format: "sharded",
      index: { sha: indexEntry.sha, name: "icourse-index.enc" },
      shards,
    };
  }

  // Legacy fallback (single-file format)
  const gz = tree.find((e) => e.path === "data/icourse.db.gz.enc");
  const raw = tree.find((e) => e.path === "data/icourse.db.enc");
  const legacy = gz || raw;
  if (!legacy) throw new Error("Database not found on data branch.");
  return {
    commitSha,
    format: "legacy",
    legacy: {
      name: legacy.path.slice("data/".length),
      sha: legacy.sha,
      compressed: !!gz,
    },
  };
}

/* ── Actions secrets API ────────────────────────────────────────────────
   Reads/writes repository-level Action secrets.  The encryption is
   libsodium ``crypto_box_seal`` against a per-repo public key — same
   scheme GitHub's REST docs show.  Requires the PAT to grant
   ``Secrets: Read and write`` (the repo-level secrets permission, NOT
   the org-level one).  Without that scope you get 403 from both endpoints.

   We rely on libsodium-wrappers being loaded as a side-effect on the
   page (it's listed in index.html before this script).  If the user
   landed on a page that didn't include it, _ensureSodium() throws.
*/

let _sodiumPromise = null;
function _ensureSodium() {
  if (!_sodiumPromise) {
    if (typeof window.sodium === "undefined" || !window.sodium.ready) {
      throw new Error(
        "libsodium-wrappers not loaded — make sure both libsodium and " +
        "libsodium-wrappers CDN <script> tags are present before js/github.js"
      );
    }
    _sodiumPromise = window.sodium.ready.then(() => window.sodium);
  }
  return _sodiumPromise;
}

async function _getRepoPublicKey(owner, repo, token) {
  // Returns { key, key_id } where key is base64-encoded libsodium public key.
  const res = await fetch(
    `${_GH_API}/repos/${owner}/${repo}/actions/secrets/public-key`,
    { headers: _ghHeaders(token) }
  );
  if (res.status === 403 || res.status === 404) {
    const body = await res.text();
    throw new Error(
      "无法读取仓库 Secrets 公钥。请确认你的 GitHub PAT 已开启 " +
      "Secrets: Read and write 权限（这是 fine-grained PAT 的独立条目，" +
      "不包含在 Contents 或 Actions 里）。" +
      `服务端返回：${res.status} ${body}`
    );
  }
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API error ${res.status}: ${body}`);
  }
  return await res.json();
}

async function _putRepoSecret(owner, repo, token, secretName,
                              encryptedB64, keyId) {
  // PUT /repos/{owner}/{repo}/actions/secrets/{secret_name}
  // 201 = created, 204 = updated.  Anything else is fatal.
  const res = await fetch(
    `${_GH_API}/repos/${owner}/${repo}/actions/secrets/${encodeURIComponent(secretName)}`,
    {
      method: "PUT",
      headers: { ..._ghHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({
        encrypted_value: encryptedB64,
        key_id: keyId,
      }),
    }
  );
  if (res.status === 201 || res.status === 204) return;
  const body = await res.text();
  if (res.status === 403) {
    throw new Error(
      "无权限写入 Secret。请确认 PAT 的 Secrets 权限设为 Read and write。" +
      `服务端返回：${res.status} ${body}`
    );
  }
  throw new Error(`GitHub API error ${res.status}: ${body}`);
}

async function _listSecretNames(owner, repo, token) {
  // Returns a Set of the repo's Actions secret NAMES (values are never
  // readable).  Lets the frontend tell "configured" from "not configured"
  // instantly — no cloud action needed.  Needs PAT Secrets: Read.
  const names = new Set();
  let page = 1;
  while (page <= 5) {
    const res = await fetch(
      `${_GH_API}/repos/${owner}/${repo}/actions/secrets?per_page=100&page=${page}`,
      { headers: _ghHeaders(token) },
    );
    if (res.status === 403 || res.status === 404) {
      throw new Error(
        "无法读取 Secrets 列表。请确认 PAT 已开启 Secrets: Read 权限。" +
        `服务端返回：${res.status}`
      );
    }
    if (!res.ok) throw new Error(`GitHub API error ${res.status}`);
    const data = await res.json();
    const arr = (data && data.secrets) || [];
    arr.forEach((s) => names.add(s.name));
    if (arr.length < 100) break;
    page++;
  }
  return names;
}

async function _getCourseIdsSecretInfo(owner, repo, token) {
  const res = await fetch(
    `${_GH_API}/repos/${owner}/${repo}/actions/secrets/COURSE_IDS`,
    { headers: _ghHeaders(token) },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`无法检查 COURSE_IDS Secret：${res.status}`);
  return await res.json();
}

async function _setCourseIdsSecret(owner, repo, token, courseIds) {
  // Convenience: encrypts the comma-joined COURSE_IDS list against the
  // repo's public key and writes it as the ``COURSE_IDS`` secret in one
  // round-trip.  Returns the canonical list that was written so the UI
  // can confirm the saved state.
  const sodium = await _ensureSodium();
  const pub = await _getRepoPublicKey(owner, repo, token);
  const value = (Array.isArray(courseIds) ? courseIds : [])
    .map(String)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(",");
  // sealed box: anyone with the public key can encrypt; only the matching
  // private key (held by GitHub Actions runner) can decrypt.
  const cipher = sodium.crypto_box_seal(
    sodium.from_string(value),
    sodium.from_base64(pub.key, sodium.base64_variants.ORIGINAL),
  );
  const cipherB64 = sodium.to_base64(
    cipher, sodium.base64_variants.ORIGINAL,
  );
  await _putRepoSecret(owner, repo, token, "COURSE_IDS", cipherB64, pub.key_id);
  return value;
}

async function _triggerSingleRunWorkflow(owner, repo, ref, token, courseIds, useOfficial, subIds, minorLang) {
  const url = `${_GH_API}/repos/${owner}/${repo}/actions/workflows/single_run.yml/dispatches`;
  const ids = (Array.isArray(courseIds) ? courseIds : [])
    .map(String).map((s) => s.trim()).filter(Boolean).join(",");
  if (!ids) throw new Error("单次运行列表为空");
  const inputs = { course_ids: ids };
  if (useOfficial) inputs.use_official_transcript = "true";
  if (minorLang) inputs.minor_lang_mode = "true";
  const sids = (Array.isArray(subIds) ? subIds : (subIds ? [subIds] : []))
    .map(String).map((s) => s.trim()).filter(Boolean).join(",");
  if (sids) inputs.sub_ids = sids;
  const res = await fetch(url, {
    method: "POST",
    headers: { ..._ghHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      ref: ref || "main",
      inputs: inputs,
    }),
  });
  if (res.status === 204) return;
  const body = await res.text();
  if (res.status === 403 || res.status === 404) {
    throw new Error(
      "无法触发 single_run workflow。请确认 PAT 已开启 Actions: Read and write " +
      `权限，且 single_run.yml 存在于 ref '${ref || "main"}'。服务端返回：${res.status} ${body}`
    );
  }
  if (res.status === 422) {
    throw new Error(
      "触发失败 (422)：通常是 inputs 不匹配 workflow 定义，或 single_run.yml " +
      `不存在于指定分支 '${ref || "main"}'。服务端返回：${body}`
    );
  }
  throw new Error(`GitHub API error ${res.status}: ${body}`);
}

async function _triggerDeleteWorkflow(owner, repo, ref, token, courseIds, subIds) {
  const url = `${_GH_API}/repos/${owner}/${repo}/actions/workflows/delete_course.yml/dispatches`;
  const ids = (Array.isArray(courseIds) ? courseIds : [])
    .map(String).map((s) => s.trim()).filter(Boolean).join(",");
  if (!ids) throw new Error("删除列表为空");
  var inputs = { course_ids: ids };
  if (subIds && subIds.length) {
    inputs.sub_ids = (Array.isArray(subIds) ? subIds : [])
      .map(String).map((s) => s.trim()).filter(Boolean).join(",");
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { ..._ghHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      ref: ref || "main",
      inputs: inputs,
    }),
  });
  if (res.status === 204) return;
  const body = await res.text();
  if (res.status === 403 || res.status === 404) {
    throw new Error(
      "无法触发删除 workflow。请确认你的 GitHub PAT 已开启 " +
      "Actions: Read and write 权限。" +
      `服务端返回：${res.status} ${body}`
    );
  }
  throw new Error(`GitHub API error ${res.status}: ${body}`);
}

async function _triggerExportWorkflow(
  owner, repo, ref, token, courseId, exportType, subIds
) {
  // Fires the existing .github/workflows/export.yml workflow_dispatch.
  // The workflow runs scripts/export_course.py (WeasyPrint) and emails
  // the resulting PDF to RECEIVER_EMAIL — same output the user gets when
  // triggering the workflow manually from the Actions UI.
  //
  // Requires the PAT to grant Actions: Write (in addition to Contents:RW).
  const url = `${_GH_API}/repos/${owner}/${repo}/actions/workflows/export.yml/dispatches`;
  const payload = {
    ref,
    inputs: {
      course_id: String(courseId),
      export_type: exportType || "PDF",
      sub_ids: subIds || "",
    },
  };
  const res = await fetch(url, {
    method: "POST",
    headers: { ..._ghHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (res.status === 204) return; // success — workflow_dispatch returns 204 No Content
  const body = await res.text();
  if (res.status === 403 || res.status === 404) {
    throw new Error(
      "无法触发导出 workflow。请确认你的 GitHub PAT 已开启 " +
      "Actions: Read and write 权限（Contents 权限不足以触发 workflow）。" +
      `服务端返回：${res.status} ${body}`
    );
  }
  if (res.status === 422) {
    throw new Error(
      "触发失败 (422)：通常是 inputs 不匹配 workflow 定义，或 export.yml " +
      `不存在于指定分支 '${ref}'。服务端返回：${body}`
    );
  }
  throw new Error(`GitHub API error ${res.status}: ${body}`);
}


async function _getCheckWorkflowInfo(owner, repo, token) {
  const url = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/check.yml`;
  const res = await fetch(url, { headers: _ghHeaders(token) });
  if (!res.ok) throw new Error(`读取定时状态失败 (${res.status})`);
  return await res.json();
}

async function _setCheckWorkflowEnabled(owner, repo, token, enabled) {
  const action = enabled ? "enable" : "disable";
  const url = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/check.yml/${action}`;
  const res = await fetch(url, { method: "PUT", headers: _ghHeaders(token) });
  if (!res.ok && res.status !== 204) {
    const body = await res.text().catch(() => "");
    throw new Error(`切换定时开关失败 (${res.status}): ${body}`);
  }
}

async function _getCheckWorkflowTimeBJT(owner, repo, ref, token) {
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/.github/workflows/check.yml?ref=${encodeURIComponent(ref || "main")}`;
  const res = await fetch(url, { headers: _ghHeaders(token) });
  if (!res.ok) return "21:15";
  const data = await res.json();
  const content = decodeURIComponent(escape(atob((data.content || "").replace(/\n/g, ""))));
  const m = content.match(/cron:\s*['"](\d+)\s+(\d+)\s+\*\s+\*\s+\*['"]/);
  if (!m) return "21:15";
  const min = Number(m[1]);
  const utcHour = Number(m[2]);
  const bjtHour = (utcHour + 8) % 24;
  return String(bjtHour).padStart(2, "0") + ":" + String(min).padStart(2, "0");
}

async function _updateCheckWorkflowTimeBJT(owner, repo, ref, token, timeBJT) {
  const parts = String(timeBJT || "21:15").split(":");
  const bjtHour = Math.max(0, Math.min(23, parseInt(parts[0], 10) || 21));
  const min = Math.max(0, Math.min(59, parseInt(parts[1], 10) || 15));
  const utcHour = (bjtHour - 8 + 24) % 24;
  const newCron = `${min} ${utcHour} * * *`;

  const branch = ref || "main";
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/.github/workflows/check.yml`;
  const getRes = await fetch(`${url}?ref=${encodeURIComponent(branch)}`, { headers: _ghHeaders(token) });
  if (!getRes.ok) throw new Error(`读取 check.yml 失败 (${getRes.status})`);
  const data = await getRes.json();
  const content = decodeURIComponent(escape(atob((data.content || "").replace(/\n/g, ""))));
  const updated = content.replace(
    /cron:\s*['"][^'"]+['"][^\n]*/,
    `cron: '${newCron}' # ${String(bjtHour).padStart(2, "0")}:${String(min).padStart(2, "0")} Beijing Time`
  );
  if (updated === content) return;

  const putRes = await fetch(url, {
    method: "PUT",
    headers: { ..._ghHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      message: `chore: set daily auto-track schedule to ${timeBJT} BJT`,
      content: btoa(unescape(encodeURIComponent(updated))),
      sha: data.sha,
      branch,
    }),
  });
  if (!putRes.ok) {
    const body = await putRes.text().catch(() => "");
    throw new Error(`更新定时时间失败 (${putRes.status}): ${body}`);
  }
}

async function _syncTrackedCoursesToDataBranch(owner, repo, token, courseIds) {
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/tracked_courses.json`;
  let sha = undefined;
  const getRes = await fetch(`${url}?ref=data`, { headers: _ghHeaders(token) });
  if (getRes.ok) {
    const existing = await getRes.json();
    sha = existing.sha;
  }
  const cleanIds = Array.from(new Set((courseIds || []).map(String).filter(Boolean)));
  const bodyObj = {
    message: "chore: sync tracked_courses.json from frontend",
    content: btoa(unescape(encodeURIComponent(JSON.stringify(cleanIds, null, 2) + "\n"))),
    branch: "data",
  };
  if (sha) bodyObj.sha = sha;
  const putRes = await fetch(url, {
    method: "PUT",
    headers: { ..._ghHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify(bodyObj),
  });
  if (!putRes.ok) {
    const body = await putRes.text().catch(() => "");
    throw new Error(`同步跟踪列表到 data 分支失败 (${putRes.status}): ${body}`);
  }
}

// ── Config self-test (test_config.yml) ─────────────────────────────────
async function _triggerTestConfigWorkflow(owner, repo, ref, token, scope) {
  const url = `${_GH_API}/repos/${owner}/${repo}/actions/workflows/test_config.yml/dispatches`;
  const reqBody = { ref: ref || "main" };
  if (scope) reqBody.inputs = { scope: scope };
  const res = await fetch(url, {
    method: "POST",
    headers: { ..._ghHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify(reqBody),
  });
  if (res.status === 204) return;
  const body = await res.text().catch(() => "");
  if (res.status === 403 || res.status === 404) {
    throw new Error(
      "无法触发自测 workflow。请确认 PAT 已开启 Actions: Read and write 权限，" +
      `且 test_config.yml 已部署到 ref '${ref || "main"}'。服务端：${res.status} ${body}`
    );
  }
  throw new Error(`GitHub API error ${res.status}: ${body}`);
}

// Return the newest run of a workflow file: {id, status, conclusion, html_url, created_at}.
async function _getLatestWorkflowRun(owner, repo, workflowFile, token) {
  const url = `${_GH_API}/repos/${owner}/${repo}/actions/workflows/${workflowFile}/runs?per_page=1`;
  const res = await fetch(url, { headers: _ghHeaders(token) });
  if (!res.ok) throw new Error(`读取运行状态失败 (${res.status})`);
  const data = await res.json();
  const run = (data.workflow_runs || [])[0];
  if (!run) return null;
  return {
    id: run.id,
    status: run.status,          // queued | in_progress | completed
    conclusion: run.conclusion,  // success | failure | cancelled | null
    html_url: run.html_url,
    created_at: run.created_at,
  };
}

// ── Recycle bin: trash.json on the `meta` branch ───────────────────────
// The data branch is force-pushed wholesale by the DB workflows, so trash
// state lives on a dedicated `meta` branch that nothing else rewrites.
async function _getTrash(owner, repo, token) {
  const url = `${_GH_API}/repos/${owner}/${repo}/contents/trash.json?ref=meta`;
  const res = await fetch(url, { headers: _ghHeaders(token) });
  if (res.status === 404) return { list: [], sha: null };
  if (!res.ok) throw new Error(`读取垃圾桶失败 (${res.status})`);
  const data = await res.json();
  let list = [];
  try {
    list = JSON.parse(decodeURIComponent(escape(atob((data.content || "").replace(/\n/g, "")))));
  } catch { list = []; }
  if (!Array.isArray(list)) list = [];
  return { list, sha: data.sha };
}

async function _putTrash(owner, repo, token, list, sha) {
  const url = `${_GH_API}/repos/${owner}/${repo}/contents/trash.json`;
  const body = {
    message: "chore: update recycle-bin trash.json",
    content: btoa(unescape(encodeURIComponent(JSON.stringify(list || [], null, 2) + "\n"))),
    branch: "meta",
  };
  if (sha) body.sha = sha;
  const res = await fetch(url, {
    method: "PUT",
    headers: { ..._ghHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const b = await res.text().catch(() => "");
    throw new Error(`写入垃圾桶失败 (${res.status}): ${b}`);
  }
  const data = await res.json();
  return data.content ? data.content.sha : null;
}

// Safe recycle-bin edit: read the CURRENT trash.json (fresh sha), apply
// ``mutate(list) -> newList``, then PUT with that fresh sha.  Retries on a 409
// (sha raced — stale cached sha, a concurrent GC/backend write, or a
// double-click) by re-reading and re-applying, so the write can't get wedged.
// Returns { list, sha }.
async function _putTrashOp(owner, repo, token, mutate, tries) {
  tries = tries || 4;
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    const cur = await _getTrash(owner, repo, token);
    const list = mutate(Array.isArray(cur.list) ? cur.list.slice() : []);
    try {
      const sha = await _putTrash(owner, repo, token, list, cur.sha);
      return { list, sha };
    } catch (e) {
      lastErr = e;
      // Only a sha conflict is retryable; anything else (auth, network) rethrows.
      if (!/\(409\)/.test(String((e && e.message) || ""))) throw e;
    }
  }
  throw lastErr || new Error("写入垃圾桶失败：冲突重试多次仍失败");
}

// ── AI-generated lecture titles: titles.json on the `meta` branch ──────
async function _getTitles(owner, repo, token) {
  const url = `${_GH_API}/repos/${owner}/${repo}/contents/titles.json?ref=meta`;
  const res = await fetch(url, { headers: _ghHeaders(token) });
  if (res.status === 404) return { map: {}, sha: null };
  if (!res.ok) throw new Error(`读取标题失败 (${res.status})`);
  const data = await res.json();
  let map = {};
  try {
    map = JSON.parse(decodeURIComponent(escape(atob((data.content || "").replace(/\n/g, "")))));
  } catch { map = {}; }
  if (!map || typeof map !== "object" || Array.isArray(map)) map = {};
  return { map, sha: data.sha };
}

async function _putTitles(owner, repo, token, map, sha) {
  const url = `${_GH_API}/repos/${owner}/${repo}/contents/titles.json`;
  const body = {
    message: "chore: update AI lecture titles",
    content: btoa(unescape(encodeURIComponent(JSON.stringify(map || {}, null, 2) + "\n"))),
    branch: "meta",
  };
  if (sha) body.sha = sha;
  const res = await fetch(url, {
    method: "PUT",
    headers: { ..._ghHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const b = await res.text().catch(() => "");
    throw new Error(`写入标题失败 (${res.status}): ${b}`);
  }
  const data = await res.json();
  return data.content ? data.content.sha : null;
}

window.ICS.github = {
  detectRepo: _detectRepo,
  getLatestCommitSha: _getLatestCommitSha,
  fetchBlobBytes: _fetchBlobBytes,
  fetchShardManifest: _fetchShardManifest,
  triggerExportWorkflow: _triggerExportWorkflow,
  triggerDeleteWorkflow: _triggerDeleteWorkflow,
  triggerSingleRunWorkflow: _triggerSingleRunWorkflow,
  getRepoPublicKey: _getRepoPublicKey,
  putRepoSecret: _putRepoSecret,
  setCourseIdsSecret: _setCourseIdsSecret,
  getCourseIdsSecretInfo: _getCourseIdsSecretInfo,
  getCheckWorkflowInfo: _getCheckWorkflowInfo,
  setCheckWorkflowEnabled: _setCheckWorkflowEnabled,
  getCheckWorkflowTimeBJT: _getCheckWorkflowTimeBJT,
  updateCheckWorkflowTimeBJT: _updateCheckWorkflowTimeBJT,
  syncTrackedCoursesToDataBranch: _syncTrackedCoursesToDataBranch,
  triggerTestConfigWorkflow: _triggerTestConfigWorkflow,
  getLatestWorkflowRun: _getLatestWorkflowRun,
  getTrash: _getTrash,
  putTrash: _putTrash,
  putTrashOp: _putTrashOp,
  getTitles: _getTitles,
  putTitles: _putTitles,
  listSecretNames: _listSecretNames,
};
