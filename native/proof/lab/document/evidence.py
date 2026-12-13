"""Pure checks for raw helper replies from the Letter fixture. No desktop access."""

import re

from pages import LINES


def check_action(reply, generation, role):
    """Check delivery only. A changed control does not establish a printed page."""
    acted = reply.get("acted")
    return (
        role in ("scrollBar", "button")
        and isinstance(acted, dict) and acted.get("role") == role
        and reply.get("ok") is True
        and reply.get("method_used") == "ax"
        and reply.get("took_focus") is False
        and type(reply.get("generation")) is int and reply["generation"] == generation
        and not reply.get("raised") and not reply.get("target_already_front")
        and all(k not in reply for k in ("blocked_by", "fallback", "focus_restored"))
    )


def check_read(reply, window, generation):
    return (
        reply.get("ok") is True and reply.get("window") == window
        and type(reply.get("generation")) is int and reply["generation"] == generation
        and reply.get("cached") is False and reply.get("truncated") is False
        and not any(reply.get(k) for k in ("timed_out", "omitted", "surfaces", "sheet_in_parent_window"))
        and isinstance(reply.get("text"), str)
    )


def check_page(page, window, generation, outline, scoped, previous=None):
    """Bind a new exact marker to a unique static text ref and a fresh scoped read."""
    if type(page) is not int or not 1 <= page <= len(LINES):
        return False
    if not all(check_read(r, window, generation) for r in (outline, scoped)):
        return False
    line = LINES[page - 1]
    if page == 1:
        if any(other.split()[-1] in outline["text"] for other in LINES[1:]):
            return False
    elif not previous or not check_read(previous, window, generation) or line.split()[-1] in previous["text"]:
        return False
    pattern = rf'^ *(e[0-9]+) AXStaticText (?:"{re.escape(line)}"|"[^"]*" value="{re.escape(line)}")(?= |$)'
    refs = re.findall(pattern, outline["text"], re.MULTILINE)
    e = scoped.get("element")
    return (
        len(refs) == 1 and isinstance(e, dict) and e.get("ref") == refs[0]
        and e.get("role") == "AXStaticText" and not e.get("secure")
        and e.get("valueTruncated") is False
        and line in (e.get("label"), e.get("value"))
    )
