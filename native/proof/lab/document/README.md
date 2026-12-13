# Reading later pages of a PDF

**Status: unqualified for desktop evaluation.** The one live attempt in [the plan](PLAN.md) stopped on a recorder failure. Page one appeared in a scoped read. There is no post-action page observation. Keep this workload out of scored runs until a separate authorized proof verifies the printed lines and safety checks through cleanup.

## Reproduce the file check

From this directory, use Python 3.10 or later. Only the second command needs Poppler's `pdftotext` on PATH.

```sh
python3 -B -m unittest -v
python3 -B pages.py
```

Both commands run without a desktop. The second prints a JSON receipt for a fresh in-memory Letter PDF. It checks every page against the ordered lines, including page boundaries. With Poppler 26.12.0 the three pages matched in one 107,888 µs subprocess call including startup and transfer. The PDF SHA-256 was `c3d6006ee47a8beea4669340af27f6e9dab4b2934d0e923edb472679a5d5d16f`. This capability needs authorized file bytes and a text layer. It says nothing about navigation, image-only scans or the file currently displayed by an app. Keep file access separate from desktop observations and never use it as a silent fallback.

## What the live probe established

The signed build 145 helper received the same synthetic document in a fresh, isolated Preview process. The full outline had only the first marker, one scrollbar, two scroll areas and no exact Next Page button. A separate role query returned one scrollbar. Its scoped read showed an enabled vertical control with a numeric zero beside the document.

| Call in order | Round trip (ms) | Overlapping local keys |
| --- | ---: | ---: |
| Fresh outline | 126.995 | 19 |
| Scoped page one | 12.983 | 2 |
| Scrollbar query | 92.997 | 15 |
| Scoped scrollbar | 18.841 | 1 |
| Request AX set_value 0.5 | 312.605 | 49 |

The write returned success, changed effect and no reported focus transfer. The recorder expected `method`, which belongs to the request. It failed before collecting the response's `method_used`, final exact key count, file comparison or page two read. The foreground sentinel reported no aborts, confirmed target exit and restored the prior foreground. The lease cleared and the temporary directory context unwound. Independent final absence checks did not run. No retry. The numbers above are diagnostic only.

## How to test the existing route

The source review used 048fec0. See [native AX rendering](../../../Sources/clara-screen/App.swift), [tree traversal](../../../Sources/ScreenCore/AXTree.swift), [the runner](../../../Sources/ScreenCore/Runner.swift) and [routing](../../../../packages/core/src/router/router.ts).

* For an ordinary window the renderer clips even filtered and ref-scoped subtrees to the window. A larger budget does not remove clipping. The AX branch of `scroll_until` needs a matching ref before it can ask for `AXScrollToVisible`. Generic scroll uses events. Selection may try a parent or press and does not prove that a page was read.
* Under the isolation gates in the plan, bind a fresh whole-window outline and scoped page one to the same lease, window and generation. Query role `AXScrollBar`, confirm the document bar by scoped ref and reject ambiguity. [MacPlatform](../../../Sources/clara-screen/MacPlatform.swift) checks AXValue writability and uses the current type for coercion. Use only an explicit AX write to this ref, with the expected generation and lease. Fractions in this probe are hypotheses for this fixture. They are not a page index.
* [evidence.py](evidence.py) provides pure checks for a future operator. Pass raw native replies to `check_action(reply, generation, "scrollBar")`. The client can fill a missing method from the request, so checking the normalized method alone loses evidence. Check each page separately with `check_page(page, window, generation, outline, scoped, previous)`. Use one-based pages and the preceding full outline for later pages. The operator remains responsible for chronology, binding the sent ref, safety checks, exact overlapping keys, unchanged bytes and cleanup. The checks have only synthetic unit coverage.
* A fresh authorized probe should first test this existing route with the corrected recorder. If the control changes without revealing the printed text, the smallest product experiment is a scoped AX action on the document scroll area. Resolve its own AXVerticalScrollBar, check ownership, orientation, numeric range and writability, move by one bounded increment, then return before and after values. Refuse unsupported providers without event fallback. Require independent fresh text checks after each move. This avoids assuming an absolute fraction maps to a page. It remains a proposal pending evidence of a product gap.
