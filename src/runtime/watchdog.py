"""Global activity watchdog — a catch-all for pipeline stalls.

The transcriber already aborts a dead *audio stream* (``StallError`` after
``STALL_SECONDS`` of no new bytes).  But a run can wedge BEFORE transcription
even starts — e.g. a synchronous network call during the prefetch of the next
lecture — somewhere that watchdog can never see.  This module is the backstop:
it wraps ``sys.stdout``/``sys.stderr`` so every log line counts as an
"activity" tick, and if the whole process goes silent for longer than the
configured timeout it interrupts the main thread (``KeyboardInterrupt``) so the
top-level driver can restart the run.

Because every pipeline phase either prints progress periodically (the ASR
heartbeat every ~30s, per-image ticks, phase banners) or completes quickly,
sustained total silence means something is genuinely stuck.
"""
from __future__ import annotations

import _thread
import sys
import threading
import time


class _ActivityStream:
    """A stdout/stderr proxy that pings a callback on every non-blank write,
    then delegates to the real stream.  Only ``write``/``flush`` are special;
    everything else (``fileno``, ``isatty``, ``encoding`` …) is forwarded so
    the wrapped stream behaves exactly like the original."""

    def __init__(self, wrapped, on_write):
        self._wrapped = wrapped
        self._on_write = on_write

    def write(self, s):
        # Blank lines / lone newlines don't count as real progress.
        if s and not s.isspace():
            self._on_write()
        return self._wrapped.write(s)

    def flush(self):
        return self._wrapped.flush()

    def __getattr__(self, name):
        return getattr(self._wrapped, name)


class ActivityWatchdog:
    """Interrupts the main thread after ``timeout_s`` of total log silence.

    Usage::

        wd = ActivityWatchdog(300)
        wd.start()
        for attempt in ...:
            wd.rearm()
            try:
                run()
                wd.disarm()
                return
            except KeyboardInterrupt:
                if wd.fired: ...treat as a stall/restart...
                else: raise
    """

    def __init__(self, timeout_s: float, check_interval_s: float = 15.0):
        self._timeout = float(timeout_s)
        self._interval = min(float(check_interval_s), max(1.0, self._timeout / 4))
        self._last = time.monotonic()
        self._lock = threading.Lock()
        self._armed = False
        self.fired = False
        self._thread: threading.Thread | None = None

    def ping(self) -> None:
        with self._lock:
            self._last = time.monotonic()

    def start(self) -> None:
        """Install the stdout/stderr proxies and launch the monitor thread.
        Idempotent-ish: call once per process."""
        sys.stdout = _ActivityStream(sys.stdout, self.ping)
        sys.stderr = _ActivityStream(sys.stderr, self.ping)
        with self._lock:
            self._last = time.monotonic()
            self._armed = True
        self._thread = threading.Thread(
            target=self._run, name="activity-watchdog", daemon=True,
        )
        self._thread.start()

    def rearm(self) -> None:
        """Reset the clock and re-enable firing for a fresh run attempt."""
        with self._lock:
            self._last = time.monotonic()
            self.fired = False
            self._armed = True

    def disarm(self) -> None:
        """Stop watching (between attempts, or after a clean finish)."""
        with self._lock:
            self._armed = False

    def _run(self) -> None:
        while True:
            time.sleep(self._interval)
            with self._lock:
                if not self._armed or self.fired:
                    continue
                silent = time.monotonic() - self._last
                if silent <= self._timeout:
                    continue
                self.fired = True
            # Write via the ORIGINAL stderr so we don't ping ourselves.
            try:
                sys.__stderr__.write(
                    f"\n[Watchdog] 流水线已静默 {silent:.0f}s"
                    f"（阈值 {self._timeout:.0f}s），判定卡死，"
                    f"正在中断本次运行以便从头重跑…\n"
                )
                sys.__stderr__.flush()
            except Exception:
                pass
            _thread.interrupt_main()
