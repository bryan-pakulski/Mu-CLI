"""/accent: the terminal's accent colour (tokens.json accents; mu.ui.theme.accent)."""

from typing import Any

from . import CommandResult, command


def _accent_names(*_args: Any, **_kwargs: Any) -> list:
    from mu.ui.theme.accent import names

    return ["auto", *names()]


@command("/accent", help="Show or set the accent colour: /accent [auto|<name>].", completer=_accent_names)
def accent_cmd(session: Any, args: str, *, allow_prompt: bool = True) -> CommandResult:
    from mu.design import accent_choices
    from mu.ui.theme import accent

    rows = accent_choices()
    labels = {row["name"]: row["label"] for row in rows}
    value = (args or "").strip().lower()
    if not value:
        chosen = accent.current()
        listing = ", ".join(["auto", *labels])
        return CommandResult(
            ok=True,
            message=f"Accent: {labels.get(chosen, 'Automatic') if chosen else 'Automatic'}. Choices: {listing}",
            data={"accent": chosen or "auto", "choices": ["auto", *labels]},
        )
    if value not in ("auto", "automatic") and value not in labels:
        return CommandResult(
            ok=False,
            message=f"Unknown accent '{value}'. Choices: {', '.join(['auto', *labels])}",
            data={"choices": ["auto", *labels]},
        )
    chosen = accent.set_accent(None if value in ("auto", "automatic") else value)
    label = labels[chosen] if chosen else "Automatic"
    return CommandResult(ok=True, message=f"Accent: {label}", data={"accent": chosen or "auto"})
