"""Typing while a turn runs in the terminal.

The generation footer reads raw keys (cbreak mode). This editor turns them into
lines: printable text builds the line, Backspace edits it, Enter submits it as an
interim message (``mu.session.interim``). Shift+Tab keeps toggling YOLO; other
escape sequences (arrows, function keys) are ignored.
"""

from __future__ import annotations

import re
from typing import List, Tuple

SHIFT_TAB = "\x1b[Z"
_CSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1bO.")
_PARTIAL = re.compile(r"\x1b(\[[0-9;?]*[ -/]*|O)?$")


class InterimLineEditor:
    def __init__(self) -> None:
        self.line = ""
        self._tail = ""  # an escape sequence split across reads

    def feed(self, chunk: str) -> Tuple[List[str], int]:
        """Consume raw input; return (submitted lines, Shift+Tab presses)."""
        data = self._tail + chunk
        self._tail = ""
        partial = _PARTIAL.search(data)
        if partial:
            self._tail = data[partial.start():]
            data = data[: partial.start()]
        toggles = data.count(SHIFT_TAB)
        data = _CSI.sub("", data.replace(SHIFT_TAB, ""))
        submitted: List[str] = []
        for ch in data:
            if ch in "\r\n":
                text = self.line.strip()
                self.line = ""
                if text:
                    submitted.append(text)
            elif ch in "\x7f\b":
                self.line = self.line[:-1]
            elif ch == "\x15":  # Ctrl-U clears the line
                self.line = ""
            elif ch == "\x1b":
                continue
            elif ch == "\t" or ch.isprintable():
                self.line += " " if ch == "\t" else ch
        return submitted, toggles
