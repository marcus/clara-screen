"""One forward pass. A trusted adapter owns the isolated session and all I/O."""

import re

from evidence import check_action, check_page, check_read, forward_scrollbar

PRINT = ("Station 1 WILLOW426", "Station 2 BASIN759", "Station 3 CORAL813")


class Stop(Exception):
    """Only constant reason codes may cross the operator boundary."""


def require(ok, reason):
    if not ok:
        raise Stop(reason)


def rows(reply):
    parsed = re.findall(r'^ *(e[0-9]+) (AX\w+) "([^"]*)"(.*)$', reply["text"], re.MULTILINE)
    require(type(reply.get("refs")) is int and len(parsed) == reply["refs"]
            and len({r[0] for r in parsed}) == len(parsed), "outline")
    return parsed


def navigate(window, lease, measure, settle, mark):
    """Fail closed before the next request. The caller must separately attest release."""
    generation = 0
    previous = None
    for page, line in enumerate(PRINT, 1):
        outline = measure("ax_tree")
        current = outline.get("generation")
        require(type(current) is int and current >= generation
                and check_read(outline, window, current), "freshOutline")
        generation = current
        for expected in PRINT:
            token = expected.split()[-1]
            require(outline["text"].count(token) == int(expected == line), "marker")
        refs = [ref for ref, role, label, tail in rows(outline)
                if role == "AXStaticText" and line in label + tail]
        require(len(refs) == 1, "printedRef")
        printed = measure("ax_tree", ref=refs[0])
        require(check_page(page, window, generation, outline, printed, previous,
                           previous_generation=previous["generation"] if previous else None,
                           lines=PRINT, trim=True), "printedLine")
        mark("printed", page=page, generation=generation, ref=refs[0], line=line)
        previous = outline
        if page == 3:
            return PRINT

        query = measure("ax_tree", role="AXScrollBar")
        require(check_read(query, window, generation), "roleQuery")
        bars = rows(query)
        require(len(bars) == 1 and bars[0][1] == "AXScrollBar", "uniqueBar")
        ref = bars[0][0]
        scoped = measure("ax_tree", ref=ref)
        require(forward_scrollbar(window, generation, page, printed, query, scoped), "bar")
        value = ("0.5", "1")[page - 1]
        mark("bar", generation=generation, ref=ref, start=scoped["element"]["value"], goal=value)
        reply = measure("act", act="set_value", method="ax", lease=lease, generation=generation,
                        target={"ref": ref}, text=value)
        after = reply.get("generation")
        require(type(after) is int and after >= generation and check_action(reply, after, "scrollBar")
                and reply.get("effect") == "changed", "delivery")
        mark("action", method=reply["method_used"], generation=after,
             effect=reply["effect"], tookFocus=reply["took_focus"])
        generation = after
        settle(.5)


def collect(bridge, slot, released_lines, actor):
    """Trusted operator calls this only after qualify returns. No desktop access."""
    require(released_lines == PRINT, "unverified")

    class Released:
        def observe(self, until):
            return bridge.Frame("Give just the final words in page order, separated by spaces.\n"
                                + "\n".join(released_lines))

        def close(self, until):
            return True

    def verify(answer, until):
        return answer == " ".join(line.split()[-1] for line in PRINT)

    return bridge.run(slot, Released(), actor, verify)
