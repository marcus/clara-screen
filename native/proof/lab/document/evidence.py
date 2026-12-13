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


def check_page(page, window, generation, outline, scoped, previous=None, *, previous_generation=None,
               lines=LINES, trim=False):
    """Bind a new exact marker to a unique static text ref and a fresh scoped read."""
    if type(page) is not int or not 1 <= page <= len(lines):
        return False
    if not all(check_read(r, window, generation) for r in (outline, scoped)):
        return False
    line = lines[page - 1]
    if page == 1:
        if any(other.split()[-1] in outline["text"] for other in lines[1:]):
            return False
    else:
        prior = generation if previous_generation is None else previous_generation
        if (type(prior) is not int or prior > generation or not previous
                or not check_read(previous, window, prior) or line.split()[-1] in previous["text"]):
            return False
    token = rf" *{re.escape(line)} *" if trim else re.escape(line)
    pattern = rf'^ *(e[0-9]+) AXStaticText (?:"{token}"|"[^"]*" value="{token}")(?= |$)'
    refs = re.findall(pattern, outline["text"], re.MULTILINE)
    e = scoped.get("element")
    return (
        len(refs) == 1 and isinstance(e, dict) and e.get("ref") == refs[0]
        and e.get("role") == "AXStaticText" and not e.get("secure")
        and e.get("valueTruncated") is False
        and any(isinstance(v, str) and (v.strip() if trim else v) == line
                for v in (e.get("label"), e.get("value")))
    )


def check_scrollbar(window, generation, page, printed, query, scoped):
    """Strict pre-write check for this fixture. Caller must first verify the page."""
    return _scrollbar(window, generation, page, printed, query, scoped, forward=False)


def forward_scrollbar(window, generation, page, printed, query, scoped):
    """Navigation only. The first verified page may begin below the very top."""
    return _scrollbar(window, generation, page, printed, query, scoped, forward=True)


def _scrollbar(window, generation, page, printed, query, scoped, *, forward):
    if type(page) is not int or page not in (1, 2):
        return False
    if not all(check_read(r, window, generation) for r in (printed, query, scoped)):
        return False
    rows = re.findall(r'^ *(e[0-9]+) AXScrollBar ', query["text"], re.MULTILINE)
    if query.get("refs") != 1 or len(rows) != 1:
        return False
    bar = scoped.get("element")
    text = printed.get("element")
    if not isinstance(bar, dict) or not isinstance(text, dict):
        return False
    if (bar.get("ref") != rows[0] or bar.get("role") != "AXScrollBar"
            or bar.get("enabled") is not True or bar.get("secure")
            or bar.get("valueTruncated") is not False or text.get("role") != "AXStaticText"):
        return False
    # Compare the decimal string exactly. Preview may begin slightly below the top.
    expected = r"0(?:\.0+)?" if page == 1 else r"0\.50*"
    if forward and page == 1:
        expected = r"0(?:\.[0-4][0-9]*)?"
    if not isinstance(bar.get("value"), str) or not re.fullmatch(expected, bar["value"]):
        return False
    frame, line = bar.get("localFrame"), text.get("localFrame")
    for rect in (frame, line):
        if not isinstance(rect, dict) or not all(
            type(rect.get(k)) in (int, float) and -1e9 < rect[k] < 1e9
            for k in ("x", "y", "width", "height")
        ):
            return False
    return (
        0 < frame["width"] < frame["height"] / 5 and frame["height"] > 100
        and line["width"] > 0 and line["height"] > 0
        and frame["x"] >= line["x"] + line["width"] * .8
        and frame["y"] <= line["y"] <= frame["y"] + frame["height"]
    )
