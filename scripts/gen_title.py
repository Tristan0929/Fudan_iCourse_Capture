#!/usr/bin/env python3
"""Generate concise topic titles for lectures from their EXISTING summaries.

Reads lecture summaries out of an already-decrypted sqlite DB, asks the LLM
for a one-line title per lecture, and merges the results into a titles.json
map keyed by sub_id. Drives the frontend's on-demand "AI 生成标题" button
(via .github/workflows/generate_title.yml) — summary in, title out, with no
ASR/OCR re-processing.

Usage:
    python scripts/gen_title.py --db data/icourse.db --titles titles.json \
        --sub-ids "s1,s2"            # specific lectures
    python scripts/gen_title.py --db data/icourse.db --titles titles.json \
        --course-id 38566            # all summarized lectures of a course
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import sqlite3
import sys
import time

# Make `src` importable when run from scripts/ or repo root.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from openai import OpenAI  # noqa: E402
from src.runtime import config  # noqa: E402

_PROMPT = (
    "下面是一节课的学习笔记。请用一句话概括这节课的主题，作为目录标题。\n"
    "要求：不超过20个汉字（若笔记以英文为主，则用英文、不超过8个单词）；"
    "只输出标题本身，不要引号、书名号、句号或任何解释说明。\n\n"
    "笔记：\n"
)

_MAX_SUMMARY_CHARS = 3000   # cap prompt size — the opening is enough for a title
_MAX_TOKENS = 200           # reasoning models need headroom or content comes back empty
_RETRY_STATUSES = {429, 500, 502, 503, 504}


def _now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _clean_title(raw: str) -> str:
    if not raw or not raw.strip():
        return ""
    line = raw.strip().splitlines()[0].strip()
    line = line.strip("“”\"'《》 ").strip()
    line = line.rstrip("。.")
    return line[:40]


def _gen_one(providers, clients, summary: str):
    """Return (title, 'provider:model') on success, else (None, None)."""
    text = (summary or "")[:_MAX_SUMMARY_CHARS]
    for p in providers:
        client = clients[p["name"]]
        for model in p["models"]:
            for attempt in range(2):
                try:
                    resp = client.chat.completions.create(
                        model=model,
                        messages=[{"role": "user", "content": _PROMPT + text}],
                        max_tokens=_MAX_TOKENS,
                    )
                    if resp.choices:
                        title = _clean_title(resp.choices[0].message.content or "")
                        if title:
                            return title, f"{p['name']}:{model}"
                    break  # responded but empty -> next model
                except Exception as e:  # noqa: BLE001
                    status = getattr(e, "status_code", None)
                    if attempt == 0 and status in _RETRY_STATUSES:
                        time.sleep(4)
                        continue
                    print(f"  {p['name']}:{model} error: {e}", file=sys.stderr)
                    break  # non-transient (or already retried) -> next model
    return None, None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="", help="path to decrypted sqlite DB (DB mode)")
    ap.add_argument("--titles", required=True, help="titles.json to read + merge into")
    ap.add_argument("--sub-ids", default="", help="comma-separated lecture sub_ids")
    ap.add_argument("--course-id", default="", help="course id (used when --sub-ids empty)")
    ap.add_argument("--summary-file", default="",
                    help="fast path: read the summary from this file instead of the DB "
                         "(single lecture; requires exactly one --sub-ids)")
    args = ap.parse_args()

    # ── Build the (sub_id -> summary) work list ───────────────────────────
    # Fast path: the frontend handed us the summary it already had, so no DB
    # decrypt is needed.  Else: read summaries from the decrypted DB.
    work = []  # list of (sub_id, summary)
    if args.summary_file:
        sub_ids = [s.strip() for s in args.sub_ids.split(",") if s.strip()]
        if len(sub_ids) != 1:
            print("::error::--summary-file requires exactly one --sub-ids.", file=sys.stderr)
            return 1
        with open(args.summary_file, encoding="utf-8") as f:
            summary = f.read()
        if not summary.strip():
            print(f"skip {sub_ids[0]}: empty summary"); return 0
        work.append((sub_ids[0], summary))
    else:
        if not args.db:
            print("::error::--db is required when --summary-file is not given.", file=sys.stderr)
            return 1
        conn = sqlite3.connect(args.db)
        conn.row_factory = sqlite3.Row
        sub_ids = [s.strip() for s in args.sub_ids.split(",") if s.strip()]
        if not sub_ids and args.course_id:
            rows = conn.execute(
                "SELECT sub_id FROM lectures WHERE course_id = ? "
                "AND summary IS NOT NULL AND summary != ''",
                (args.course_id,),
            ).fetchall()
            sub_ids = [str(r["sub_id"]) for r in rows]
        if not sub_ids:
            print("No sub_ids to process.")
            return 0
        for sid in sub_ids:
            row = conn.execute("SELECT summary FROM lectures WHERE sub_id = ?", (sid,)).fetchone()
            if not row or not row["summary"]:
                print(f"skip {sid}: no summary")
                continue
            work.append((str(sid), row["summary"]))

    if not work:
        print("Nothing to generate.")
        return 0

    try:
        with open(args.titles, encoding="utf-8") as f:
            titles = json.load(f)
        if not isinstance(titles, dict):
            titles = {}
    except Exception:  # noqa: BLE001
        titles = {}

    providers = config.resolve_model_providers()
    if not providers:
        print("::error::No LLM providers configured (no API key/URL/models).", file=sys.stderr)
        return 1
    clients = {p["name"]: OpenAI(api_key=p["api_key"], base_url=p["base_url"]) for p in providers}

    done = 0
    for sid, summary in work:
        title, model = _gen_one(providers, clients, summary)
        if title:
            titles[str(sid)] = {"title": title, "model": model, "generated_at": _now_iso()}
            done += 1
            print(f"ok {sid}: {title}  [{model}]")
        else:
            print(f"fail {sid}: all providers failed")

    with open(args.titles, "w", encoding="utf-8") as f:
        json.dump(titles, f, ensure_ascii=False, indent=2)
        f.write("\n")

    print(f"Generated {done}/{len(work)} title(s).")
    # Exit non-zero only if we were asked to do work and produced nothing,
    # so the frontend can surface a clear failure.
    return 0 if done else 1


if __name__ == "__main__":
    sys.exit(main())
