# Reading later pages of a PDF

Start with the [forward navigation workflow](NAVIGATION.md) and its
[successful three-page run](NAVIGATION-RESULT.md). The older experiment below
required the scrollbar to start at exactly zero.

**Strict qualification withheld.** A separate run verified all three printed lines and cleanup. The operator accepted a nonzero starting position outside the written plan. Keep this workload out of scoring. The original diagnostic remains invalid.

## Reproduce the file check

From this directory, use Python 3.10 or later. Only the second command needs Poppler's `pdftotext` on PATH.

```sh
python3 -B -m unittest -v
python3 -B pages.py
```

Both commands run without a desktop. The second prints a JSON receipt for a fresh in-memory Letter PDF. It checks every page against the ordered lines, including page boundaries. With Poppler 26.12.0 the three pages matched in one 107,888 µs subprocess call including startup and transfer. The PDF SHA-256 was `c3d6006ee47a8beea4669340af27f6e9dab4b2934d0e923edb472679a5d5d16f`. This capability needs authorized file bytes and a text layer. It says nothing about navigation, image-only scans or the file currently displayed by an app. Keep file access separate from desktop observations and never use it as a silent fallback.

## Independent run at 85b275b

One fresh Letter PDF used the same geometry and three new markers. Poppler verified the ordered pages in 117.614 ms before launch. The SHA-256 was `38a8c95c50ef60dda947f486b053119b38c30c8e0b319f93e427149ff0ed406f`. The private registration manifest hashed to `014b13b74bcb1d0a57fdb56a5d23b748d3fd86015b6086176dd490f3d1bb5604`. The operator used signed build 145, one isolated Preview window, a background lease and only explicit AX scrollbar writes. It rechecked identity and file bytes before each measured call, queried and scoped the unique scrollbar before each write and waited 500 ms after each write. Each new outline contained only the expected marker. Each scoped static text label matched the full printed line.

| Printed line | Outline ms | Scoped text ms | Bar query ms | Scoped bar ms | Following write ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Station 1 CEDAR538 | 136.010 | 13.294 | 97.616 | 17.514 | 300.783 |
| Station 2 RIDGE271 | 85.500 | 13.066 | 81.893 | 21.135 | 254.480 |
| Station 3 MARBLE963 | 83.225 | 11.868 | | | |

Both raw responses reported `method_used=ax`, role `scrollBar`, changed effect and no focus transfer. The writes requested 0.5 and 1. Generation stayed at 1. The 6 ms sentinel verified 510 local keys with 2 to 46 overlapping each of the 12 measured calls. Maximum heartbeat gap was 32.82 ms. Bytes matched after lease release, Preview exited, prior foreground returned, no listed leases remained and the temporary directory was absent. The supervisor finished in 5.812 s, 6.213 s including transport with the sentinel prebuilt.

**Deviation.** The inherited operator used an absolute tolerance below 0.02. It proceeded from 0.01226276049579129 despite the written zero requirement. The second position was exactly 0.5. This demonstrates later-page access on one layout. It cannot establish strict compliance, transfer across zoom levels, or a general mapping from fractions to page numbers. No replay.

For a future authorized operator, call `check_scrollbar(window, generation, page, printed, query, scoped)` after verifying the printed page. Supply raw scoped text, role query and scoped bar replies. The pure check requires exactly zero before the first write and exactly 0.5 before the second. It rejects the observed starting value. It performs no desktop actions. Keep isolation, guard checks and cleanup in the private operator.

## Original diagnostic

The signed build 145 helper received the same synthetic document in a fresh, isolated Preview process. The full outline had only the first marker, one scrollbar, two scroll areas and no exact Next Page button. A separate role query returned one scrollbar. Its scoped read showed an enabled vertical control within the operator's zero tolerance beside the document.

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
* After a write, discard old refs. If the generation advances, revalidate the same leased PID and window, pass the independently recorded prior generation as `previous_generation` to `check_page`, then bind the new outline, printed text and controls within the new generation. Reject regressions and changes within a page. Generation changes were simulated only.
