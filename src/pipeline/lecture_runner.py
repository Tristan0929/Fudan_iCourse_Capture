"""Per-lecture state machine: prefetch → ASR → OCR drain → summarize → release.

One ``LectureRunner`` instance drives one lecture from "started" to either
"summary saved" or "deliberately skipped".  The class is single-use — make a
new instance per lecture so error state can't leak across runs.

Phases (named like the original ``main.process_lecture`` for diff-friendly
log greps):

  A  short-circuit ``summary already exists`` → mark processed, return.
  B  ``PPTPipeline.submit`` with ``defer_ocr=True``: stages 1-3 (fetch,
     register, dedup) run inline; the OCR jobs are held on the returned
     ``PPTAsyncHandle`` and only enter the pool at drain time, so ASR in
     Phase D gets the CPU to itself.
  C  schedule **next** lecture's prefetch (images always; audio only when
     the next lecture will actually be ASR-transcribed) so its download
     overlaps with the current lecture's ASR.
  D  transcript: cached → official iCourse transcript (when preferred) →
     video ASR → official transcript if no video URL.  Official transcripts
     are completeness-checked in either path.  For ASR, ``Scheduler.audio_downloader
     .get`` blocks for the ffmpeg spawn scheduled earlier, then
     ``Transcriber.transcribe_tail`` reads PCM from the disk file with
     tail-f semantics while ffmpeg keeps writing.
  E  ``handle.drain()`` submits the deferred OCR jobs and blocks for them.
  E2 ``PPTPipeline.prefetch_and_ocr`` spawns a background thread that
     collects + dedups + OCRs the next lecture's pages, overlapping with
     this lecture's LLM wait; leftovers are absorbed by the next
     ``submit``.
  F  ``bucketer.assemble`` builds the prompt; ``Summarizer.summarize``
     calls the LLM round-robin until one succeeds.
  G  persist ``update_summary``, ``mark_processed``, ``clear_error``.
  H  ``audio_downloader.release`` kills ffmpeg + deletes scratch file.

The runner never owns the WebVPN session check; the orchestrator
(LectureRunner's caller) calls ``_check_session`` between lectures so all
threads pick up refreshed cookies through the shared ``ICourseClient``.
"""

from __future__ import annotations

import re
import time
from typing import TYPE_CHECKING, Optional

from src.ai import bucketer
from src.pipeline.ppt_pipeline import PPTPipeline
from src.ai.transcriber import IncompleteAudioError, NoAudioStreamError
from src.runtime import config

if TYPE_CHECKING:
    from src.data.database import Database
    from src.api.icourse import ICourseClient
    from src.runtime.reporter import Reporter
    from src.runtime.scheduler import Scheduler
    from src.ai.summarizer import Summarizer
    from src.ai.transcriber import Transcriber


class LectureRunner:
    """Run one lecture end-to-end.  Construct once per orchestration session,
    call ``run`` for each lecture in order."""

    def __init__(self, client: "ICourseClient", db: "Database",
                 scheduler: "Scheduler", transcriber: "Transcriber",
                 summarizer: "Summarizer", reporter: "Reporter"):
        self._client = client
        self._db = db
        self._scheduler = scheduler
        self._transcriber = transcriber
        self._summarizer = summarizer
        self._reporter = reporter
        self._ppt = PPTPipeline(db, scheduler, reporter)
        # Official-transcript segments fetched during the prefetch decision
        # (``_needs_audio``), keyed by sub_id, so ``_get_transcript`` doesn't
        # re-fetch them one lecture later.
        self._official_cache: dict[str, list[dict]] = {}

    # ── Public entry point ──────────────────────────────────────────────

    def run(self, course_id: str, course_title: str, lecture: dict,
            next_info: Optional[tuple[str, str]] = None, force_official: bool = False) -> Optional[str]:
        """Process one lecture.  Returns the summary text or None.

        ``next_info``: ``(course_id, sub_id)`` of the next lecture, used to
        kick off its prefetch concurrently.  Pass ``None`` for the last
        lecture in the batch.
        """
        sub_id = str(lecture["sub_id"])
        sub_title = lecture.get("sub_title", sub_id)
        date = lecture.get("date", "")
        t_start = time.time()
        self._reporter.lecture_start(course_title, sub_title, date)

        existing = self._db.get_lecture(sub_id)
        # ── Phase A — short-circuit if a summary already exists ─────────
        # (skipped under RESUMMARIZE so existing summaries get regenerated)
        if self._has_summary(existing) and not config.RESUMMARIZE:
            self._reporter.lecture_skip_v2_done(
                sub_title, len(existing["summary"])
            )
            self._schedule_next(next_info)
            self._db.mark_processed(sub_id)
            self._db.clear_error(sub_id)
            # The return value feeds the email batch — suppress it when
            # this summary already went out so it isn't re-sent.
            if existing.get("emailed_at"):
                return None
            return existing["summary"]

        # ── Fast re-summary path ───────────────────────────────────────
        # Under RESUMMARIZE, skip ALL media work — NO video/audio download,
        # NO ASR, NO PPT re-fetch/OCR, NO prefetch of the next lecture — and
        # re-run the (updated 1:4) prompt over whatever source text is already
        # stored.  That source is the stored transcript, the already-OCR'd PPT
        # text, or both.  Lectures whose ASR was empty/sparse with no official
        # subtitle have an EMPTY transcript and were summarized from PPT alone;
        # we must still be able to re-summarize those here (otherwise the run
        # would fall through to the full ASR path, which has no login session).
        if config.RESUMMARIZE and existing:
            transcript = existing.get("transcript") or ""
            has_ppt = bool(self._db.get_done_ppt_pages(sub_id))
            if transcript.strip() or has_ppt:
                # The fast path skips _get_transcript, where these flags are
                # normally set.  Reconstruct them from the persisted source so
                # the summary_model label stays consistent across re-summaries
                # (and a prior lecture's state can't leak in).
                src = (existing.get("transcript_source") or "").strip()
                self._used_official = (src == "official")
                self._used_whisper = (src == "whisper")
                if transcript.strip():
                    self._reporter.info(
                        f"    [Re-summary] Reusing stored transcript "
                        f"({len(transcript)} chars) — no download / ASR / OCR."
                    )
                else:
                    self._reporter.info(
                        "    [Re-summary] No transcript; re-summarizing from "
                        "stored PPT OCR — no download / ASR / OCR."
                    )
                summary = self._summarize(sub_id, course_title, transcript, None)
                if summary is None:
                    return None
                self._db.mark_processed(sub_id)
                self._db.clear_error(sub_id)
                elapsed = time.time() - t_start
                self._reporter.lecture_done(course_title, sub_title, elapsed)
                return summary

        # ── Phase B — submit PPT pipeline (fetch + dedup, no OCR yet) ──
        # OCR is deferred (defer_ocr=True) so ASR in Phase D gets exclusive
        # CPU.  OCR will be submitted in Phase E (handle.drain()).
        ppt_handle = self._ppt.submit(
            self._client, course_id, sub_id, defer_ocr=True,
        )

        # ── Phase C — schedule next lecture's prefetch ─────────────────
        # Done BEFORE ASR so the next audio download can start filling its
        # AudioDownloader slot while we transcribe.  Both audio + image
        # prefetches are idempotent so this is safe to call any time.
        self._schedule_next(next_info)

        # ── Phase D — ASR transcription ────────────────────────────────
        transcript, transcript_segments = self._get_transcript(
            existing, course_id, sub_id,
         force_official=force_official)
        if transcript is None:
            # No video AND no official subtitle (handled in _get_transcript).
            # Last resort: summarize from the PPT OCR text, if any.
            ppt_handle.drain()
            self._reporter.info(
                "    [Fallback] No ASR transcript and no official subtitle; "
                "trying PPT OCR text..."
            )
            summary = self._summarize_from_ppt(
                sub_id, course_title, sub_title, t_start,
            )
            if summary:
                return summary
            # Leave this lecture UNprocessed: a missing video may appear on a
            # later run, so it should be retried rather than given up on.
            self._reporter.info(
                "    [No content] No video, no subtitle, no PPT — will retry next run."
            )
            return None

        # ── Phase E — drain remaining OCR work ─────────────────────────
        ppt_stats = ppt_handle.drain()
        _ = ppt_stats  # stats are emitted by PPTAsyncHandle.drain via reporter

        # ── Phase E2 — kick off next lecture's OCR (runs during LLM) ───
        # Images were prefetched in Phase C; prefetch_and_ocr spawns a
        # background thread that collects them, dedups and submits OCR,
        # so the whole thing genuinely overlaps with this lecture's LLM
        # wait.  Whatever isn't finished when the LLM returns is absorbed
        # by the next lecture's own PPTPipeline.submit().
        if next_info:
            next_course, next_sub = next_info
            self._ppt.prefetch_and_ocr(self._client, next_course, next_sub)

        # ── Phase F — bucketed-prompt LLM summary ──────────────────────
        if not transcript.strip():
            # ASR ran but produced nothing, and _get_transcript already tried
            # the official subtitle without success.  Try the PPT OCR text
            # before concluding the lecture has no usable content.
            self._reporter.info(
                "    ASR transcript empty and no official subtitle; "
                "trying PPT OCR text..."
            )
            self._release_audio(sub_id)
            summary = self._summarize_from_ppt(
                sub_id, course_title, sub_title, t_start,
            )
            if summary:
                return summary
            # Genuinely nothing anywhere (no audio content, no subtitle, no
            # PPT).  Mark processed so it isn't retried every run.
            self._reporter.info(
                "    [No content] No ASR, no official subtitle, no PPT text — "
                "nothing to summarize; marking as processed."
            )
            self._db.mark_processed(sub_id)
            self._db.clear_error(sub_id)
            return None

        summary = self._summarize(
            sub_id, course_title, transcript, transcript_segments,
        )
        if summary is None:
            self._release_audio(sub_id)
            return None

        # ── Phase G — persist + clear errors ───────────────────────────
        self._db.mark_processed(sub_id)
        self._db.clear_error(sub_id)

        # ── Phase H — release audio resources (ffmpeg + file) ──────────
        self._release_audio(sub_id)

        elapsed = time.time() - t_start
        self._reporter.lecture_done(course_title, sub_title, elapsed)
        return summary

    # ── Internal helpers ────────────────────────────────────────────────

    def _summarize_from_ppt(self, sub_id: str, course_title: str,
                            sub_title: str, t_start: float) -> Optional[str]:
        """Last-resort summary built from PPT OCR text when no transcript
        (ASR or official subtitle) is available.  Returns the summary on
        success (and marks the lecture processed), else None.  OCR must have
        already been drained by the caller."""
        kept_pages = self._db.get_done_ppt_pages(sub_id)
        if not kept_pages:
            self._reporter.info(
                "    [PPT fallback] No usable PPT OCR pages for this lecture."
            )
            return None
        self._reporter.info(
            f"    [PPT fallback] Summarizing from {len(kept_pages)} PPT page(s)..."
        )
        placeholder = (
            "（本节课录播视频与官方字幕均不可用，以下请严格依据下方提取到的课堂 PPT 文本内容，"
            "整理出条理清晰的复习笔记，切勿编造未出现的内容。）"
        )
        summary = self._summarize(sub_id, course_title, placeholder, None)
        if summary:
            self._db.mark_processed(sub_id)
            self._db.clear_error(sub_id)
            elapsed = time.time() - t_start
            self._reporter.lecture_done(course_title, sub_title, elapsed)
            return summary
        self._reporter.info(
            "    [PPT fallback] PPT-based summary came back empty."
        )
        return None

    @staticmethod
    def _has_summary(existing: dict | None) -> bool:
        return bool(
            existing
            and existing.get("summary")
        )

    def prefetch_first(self, course_id: str, sub_id: str) -> None:
        """Prefetch for the first lecture in the batch — same decision
        logic (skip the audio download when transcription won't need it)
        as the in-loop Phase C prefetch."""
        self._schedule_next((course_id, sub_id))

    def _schedule_next(self, next_info: Optional[tuple[str, str]]):
        if next_info is None:
            return
        next_course, next_sub = next_info
        # Image prefetch is always useful; the audio download — a full
        # ffmpeg pull of the lecture — only when the next lecture will
        # actually be ASR-transcribed.  Both are idempotent so repeated
        # invocations are no-ops; the audio side blocks on its semaphore
        # until a download slot frees.
        self._scheduler.prefetch_lecture(
            self._client, next_course, next_sub,
            audio=self._needs_audio(next_sub),
        )

    def _needs_audio(self, sub_id: str) -> bool:
        """False when transcription won't need the audio stream: a cached
        transcript exists, or the official transcript looks usable.  Keeps
        prefetching from spending a download slot (and a full lecture of
        bandwidth) on audio that would just be killed in Phase H."""
        existing = self._db.get_lecture(sub_id)
        self._used_official = False
        if existing and existing.get("transcript"):
            return False
        if config.USE_OFFICIAL_TRANSCRIPT:
            try:
                segments = self._client.get_transcript_segments(sub_id)
                # No tail hint at prefetch time — the lecture's PPT rows
                # aren't registered yet.  _get_transcript re-checks with
                # the hint and schedules the download then if needed.
                if self._official_transcript_usable(segments):
                    self._official_cache[sub_id] = segments
                    return False
            except Exception as e:
                self._reporter.info(
                    f"    [Official transcript] probe for {sub_id} failed: "
                    f"{type(e).__name__}: {e}"
                )
        return True

    @staticmethod
    def _official_transcript_usable(segments: list[dict] | None,
                                    max_gap_minutes: int = 20,
                                    duration_hint_s: int = 0) -> bool:
        """True if the official transcript is complete enough to use.

        Looks for a >``max_gap_minutes`` hole in three places: before the
        first segment (head truncation), between segments, and — when a
        duration hint is known (the last PPT screenshot offset, a lower
        bound on lecture length) — after the last segment (tail
        truncation)."""
        if not segments:
            return False
        max_gap_ms = max_gap_minutes * 60_000
        if segments[0]["start_ms"] > max_gap_ms:
            return False
        prev_end = segments[0]["end_ms"]
        for seg in segments[1:]:
            if seg["start_ms"] - prev_end > max_gap_ms:
                return False
            prev_end = max(prev_end, seg["end_ms"])
        if duration_hint_s and duration_hint_s * 1000 - prev_end > max_gap_ms:
            return False
        return True

    def _get_transcript(self, existing: dict | None, course_id: str,
                        sub_id: str, force_official: bool = False) -> tuple[Optional[str], Optional[list]]:
        """Return (transcript, segments) or (None, None) on skip.

        Prefer video ASR by default, with official subtitles as the fallback
        when no video URL exists.  The manual option still prefers official
        subtitles before attempting video ASR.
        """
        self._used_official = False
        self._used_whisper = False
        if force_official:
            self._reporter.info(
                "    [Fallback] Trying official transcript + PPT OCR..."
            )
            official = self._try_official_transcript(sub_id) or self._try_relaxed_official(sub_id)
            if official is not None:
                self._used_official = True
                self._reporter.info("    [OK] Fallback to official transcript succeeded.")
                return official
            err_msg = "无 ffmpeg，无 official transcript"
            self._db.update_error(sub_id, "transcribe", err_msg)
            raise RuntimeError(err_msg)

        if existing and existing.get("transcript"):
            self._reporter.info(
                f"    Transcript exists "
                f"({len(existing['transcript'])} chars), "
                f"skipping transcription."
            )
            return existing["transcript"], None

        # The manual option prefers official subtitles; both workflow types
        # use the same fallback below if the video URL is unavailable.
        if config.USE_OFFICIAL_TRANSCRIPT:
            official = self._try_official_transcript(sub_id)
            if official is not None:
                self._used_official = True
                return official

        # Pull the audio handle.  ``schedule`` is idempotent — usually the
        # previous lecture already kicked it off (Phase C), but for the
        # first lecture in the batch we still need to fire it ourselves.
        downloader = self._scheduler.audio_downloader
        downloader.schedule(self._client, course_id, sub_id)
        try:
            handle = downloader.get(sub_id, timeout=120)
        except TimeoutError as e:
            self._reporter.info(f"    [SKIP] {e}")
            self._db.update_error(sub_id, "transcribe", str(e))
            return None, None
        if handle is None:
            if not config.USE_OFFICIAL_TRANSCRIPT:
                self._reporter.info(
                    "    No video URL, trying official transcript."
                )
                official = self._try_official_transcript(sub_id) or self._try_relaxed_official(sub_id)
                if official is not None:
                    self._used_official = True
                    return official
                # Both official sources failed: fall through to the no_video
                # handling below (return the (None, None) contract, never a
                # bare None, or the caller's tuple-unpack raises TypeError).
                self._reporter.lecture_skip_no_video(
                    existing.get("sub_title", sub_id) if existing else sub_id
                )
                self._db.update_error(sub_id, "no_video", "no playable video URL")
                return None, None
            # AudioDownloader returns None when get_video_url() returned
            # None — i.e. the lecture has no playable video, and the
            # official transcript is unavailable or incomplete.  Record an
            # error so the lecture can be retried if either source appears
            # later.
            # The "no_video" stage is a contract with the frontend, which
            # renders it as a gray "无视频" hint instead of a red failure.
            self._reporter.lecture_skip_no_video(
                existing.get("sub_title", sub_id) if existing else sub_id
            )
            self._db.update_error(sub_id, "no_video", "no playable video URL")
            return None, None

        try:
            transcript, segments = self._transcriber.transcribe_tail(
                handle.path, handle.process, handle.stderr_chunks,
            )
            from src.runtime import config as _cfg
            if (
                _cfg.MINOR_LANG_MODE
                and transcript
                and self._summarizer is not None
                and self._summarizer.check_transcript_garbled(transcript)
            ):
                self._reporter.info(
                    "    [MinorLang] SenseVoice output looks garbled; "
                    "re-transcribing locally with faster-whisper..."
                )
                w_text, w_segs = self._transcriber.transcribe_whisper_raw(handle.path)
                if w_text:
                    transcript, segments = w_text, w_segs
                    self._used_whisper = True
                    self._reporter.info(
                        f"    [MinorLang] Whisper fallback succeeded: {len(w_text)} chars"
                    )
        except NoAudioStreamError as e:
            self._reporter.info(f"    [SKIP] Video-only (no audio stream): {e}")
            self._db.update_error(sub_id, "transcribe", str(e))
            self._db.mark_processed(sub_id)
            self._release_audio(sub_id)
            return None, None
        except IncompleteAudioError as e:
            # Truncated download (ffmpeg may even exit 0 on a server-side
            # cut).  Don't persist the partial transcript — it would
            # short-circuit the retry — just record the error so the
            # lecture is retried up to max_errors times.
            self._reporter.info(
                f"    [SKIP] Incomplete audio, will retry next run: {e}"
            )
            self._db.update_error(sub_id, "transcribe", str(e))
            self._release_audio(sub_id)
            return None, None
        except Exception as e:
            self._reporter.info(
                f"    [FAIL] Transcription error: {type(e).__name__}: {e}"
            )
            # A 403/Forbidden means the platform is blocking this video download;
            # retrying the same stream won't help.  Switch straight to official
            # subtitles (+ PPT OCR, combined in _summarize) so a multi-course run
            # auto-recovers on the spot instead of burning 3 ASR retries first.
            if (
                ("403" in str(e) or "Forbidden" in str(e))
                and not config.USE_OFFICIAL_TRANSCRIPT
            ):
                self._reporter.info(
                    "    [Fallback] Video download forbidden (403); "
                    "switching to official subtitles + PPT..."
                )
                official = (
                    self._try_official_transcript(sub_id)
                    or self._try_relaxed_official(sub_id)
                )
                if official is not None:
                    # The helper already released the audio slot on success.
                    self._used_official = True
                    self._reporter.info(
                        "    [OK] Recovered via official subtitles after 403."
                    )
                    return official
            self._release_audio(sub_id)
            self._db.update_error(sub_id, "transcribe", str(e))
            raise

        # ASR ran but produced nothing usable.  Two cases:
        #   (1) a truly empty transcript (0 segments), or
        #   (2) a near-silent / very low-volume recording where ASR emits only
        #       filler ("嗯 / yeah / okay …") — not empty, but no real content.
        # Both mean the platform's official subtitles are worth a try; only if
        # those are empty/also-sparse do we fall back to the ASR output.
        asr_empty = not (transcript and transcript.strip())
        asr_sparse = (not asr_empty) and self._transcript_is_sparse(transcript)
        if asr_empty or asr_sparse:
            self._reporter.info(
                "    ASR produced "
                + ("an empty" if asr_empty else "a very sparse (almost no speech)")
                + " transcript; trying official subtitles..."
            )
            official = (
                self._try_official_transcript(sub_id)
                or self._try_relaxed_official(sub_id)
            )
            # Use official only if it is clearly richer than the sparse ASR
            # (for a genuinely empty class the official subs are filler too, so
            # we keep whichever we have and let the summary say "no content").
            if official is not None and (
                asr_empty
                or len((official[0] or "").strip()) > len(transcript.strip()) * 2
            ):
                self._used_official = True
                self._reporter.info(
                    "    [OK] Fell back to official subtitles after "
                    + ("empty" if asr_empty else "sparse") + " ASR."
                )
                return official
            self._reporter.info(
                "    No usable official subtitles — this lecture appears to "
                "have no lecturable content."
            )

        # Record how this transcript was obtained so the frontend can label the
        # source persistently.  An empty transcript here means ASR found nothing
        # and official subtitles were unusable too — the summary (if any) will
        # come from PPT OCR alone, so leave the source blank.
        asr_src = (
            "whisper" if self._used_whisper
            else "asr" if (transcript and transcript.strip())
            else ""
        )
        self._db.update_transcript(sub_id, transcript, source=asr_src)
        return transcript, segments

    # Filler tokens that carry no lecture content, used to decide whether an
    # ASR transcript is effectively empty (triggering the official-subtitle
    # rescue).  Conservative by design — real lectures have thousands of
    # substantive characters, so this only fires on near-silent recordings.
    _FILLER_RE = re.compile(
        r"(yeah|okay|ok|um+|uh+|huh|hmm+|mm+|mhm|yep|yup|\ber\b|hi|hey|"
        r"what'?s up|you know|i see)",
        re.IGNORECASE,
    )
    _FILLER_CJK_RE = re.compile(r"[嗯啊呃唉哦噢额诶呀哈嘿喔嗯]")

    def _transcript_is_sparse(self, transcript: str, min_substantive: int = 120) -> bool:
        """True when a non-empty transcript has almost no real content.

        Strips whitespace, punctuation and common filler words/sounds, then
        checks whether fewer than ``min_substantive`` word characters remain.
        """
        if not transcript:
            return True
        core = self._FILLER_RE.sub("", transcript)
        core = self._FILLER_CJK_RE.sub("", core)
        core = re.sub(r"[\s\W_]+", "", core, flags=re.UNICODE)  # keep CJK + latin + digits
        return len(core) < min_substantive

    def _try_relaxed_official(
            self, sub_id: str) -> tuple[str, list[dict]] | None:
        """Relaxed official transcript fallback when video is unavailable."""
        try:
            segments = self._client.get_transcript_segments(sub_id)
            if not segments:
                return None
            transcript = " ".join(s["text"] for s in segments if s.get("text"))
            if not transcript.strip():
                return None
            self._reporter.info(
                f"    [Fallback] Using relaxed official transcript "
                f"({len(transcript)} chars, {len(segments)} segments)"
            )
            self._db.update_transcript(sub_id, transcript, source="official")
            self._release_audio(sub_id)
            return transcript, segments
        except Exception as e:
            self._reporter.info(
                f"    [Fallback] Relaxed official transcript failed: "
                f"{type(e).__name__}: {e}"
            )
            return None

    def _try_official_transcript(
            self, sub_id: str) -> tuple[str, list[dict]] | None:
        """Fetch and save a usable official transcript for either source path."""
        try:
            segments = self._official_cache.pop(sub_id, None)
            if segments is None:
                segments = self._client.get_transcript_segments(sub_id)
            # Phase B registered PPT rows, so the final screenshot gives a
            # lower bound for detecting a missing subtitle tail.
            duration_hint = self._db.get_max_ppt_created_sec(sub_id)
            if not self._official_transcript_usable(
                    segments, duration_hint_s=duration_hint):
                self._reporter.info(
                    "    [Official transcript] unavailable or incomplete"
                )
                return None
            transcript = " ".join(s["text"] for s in segments)
            self._reporter.info(
                f"    Using official transcript "
                f"({len(transcript)} chars, {len(segments)} segments)"
            )
            self._db.update_transcript(sub_id, transcript, source="official")
            self._release_audio(sub_id)
            return transcript, segments
        except Exception as e:
            self._reporter.info(
                f"    [Official transcript] unavailable: "
                f"{type(e).__name__}: {e}"
            )
            return None

    def _summarize(self, sub_id: str, course_title: str, transcript: str,
                   transcript_segments: list[dict] | None) -> Optional[str]:
        try:
            kept_pages = self._db.get_done_ppt_pages(sub_id)
            prompt_text, mode = bucketer.assemble(
                transcript, transcript_segments, kept_pages,
            )
            self._reporter.info(
                f"    [Time] Generating summary at "
                f"{time.strftime('%H:%M:%S')}"
                f" — mode={mode}, prompt={len(prompt_text)} chars"
            )
            summary, model_used = self._summarizer.summarize(
                course_title, prompt_text,
            )
            self._reporter.info(
                f"    [OK] Summary by {model_used}: {len(summary)} chars"
            )
            if getattr(self, "_used_official", False) and "(官方字幕)" not in str(model_used):
                model_used = f"{model_used} (官方字幕)"
            if getattr(self, "_used_whisper", False) and "(Whisper)" not in str(model_used):
                model_used = f"{model_used} (Whisper)"
            self._db.update_summary(sub_id, summary, model_used)
            return summary
        except Exception as e:
            self._reporter.info(
                f"    [FAIL] Summarization error: {type(e).__name__}: {e}"
            )
            self._db.update_error(sub_id, "summarize", str(e))
            raise

    def _release_audio(self, sub_id: str):
        try:
            self._scheduler.audio_downloader.release(sub_id)
        except Exception as e:
            self._reporter.info(
                f"    [WARN] audio release failed: {type(e).__name__}: {e}"
            )


