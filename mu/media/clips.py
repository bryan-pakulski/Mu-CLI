"""Turn a raw browser recording into a clip that plays and seeks everywhere.

``MediaRecorder`` output has no duration or seek index, and window captures change size
when the window does. ffmpeg re-encodes it to H.264 MP4 and can keep only the end.
Without ffmpeg the raw recording is kept, unless trimming was asked for.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile

TIMEOUT_SECONDS = 300
_SUFFIX = {"video/webm": ".webm", "video/mp4": ".mp4"}
# H.264 needs even sizes; 1920 wide is plenty for chat playback.
_SCALE = "scale='trunc(min(1920,iw)/2)*2':-2"


class ClipError(RuntimeError):
    """The recording could not be turned into a clip."""


def _run(argv: list[str]) -> None:
    try:
        done = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                              timeout=TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        raise ClipError("processing the recording took too long") from None
    if done.returncode:
        lines = done.stderr.strip().splitlines()
        raise ClipError(f"ffmpeg failed: {lines[-1][:200] if lines else 'no details'}")


def finish(data: bytes, mime_type: str, *, keep_last: int = 0) -> tuple[bytes, str]:
    """Return ``(bytes, mime_type)`` of the playable clip."""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        if keep_last:
            raise ClipError("keeping only the end needs ffmpeg, which isn't installed")
        return data, mime_type
    base = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-protocol_whitelist", "file"]
    with tempfile.TemporaryDirectory(prefix="mu-clip-") as folder:
        raw, full, out = (os.path.join(folder, n) for n in ("raw" + _SUFFIX[mime_type], "full.mp4", "out.mp4"))
        with open(raw, "wb") as handle:
            handle.write(data)
        encode = ["-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
                  "-movflags", "+faststart"]
        _run([*base, "-i", raw, "-vf", _SCALE, *encode, full])
        result = full
        if keep_last:
            # Only the re-encoded file has a duration, which seeking from the end needs.
            _run([*base, "-sseof", f"-{int(keep_last)}", "-i", full, *encode, out])
            result = out
        with open(result, "rb") as handle:
            return handle.read(), "video/mp4"
