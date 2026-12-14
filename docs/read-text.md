# Reading drawn text on macOS

Use `desktop_read_text` for text that accessibility does not expose: a spreadsheet grid drawn on a canvas, a chart, a terminal or code editor in an Electron app, a PDF page, a remote desktop view. The helper takes a picture of the window, recognizes the text with Apple's Vision framework on the Mac and returns the lines. Where `desktop_ax` has the text, prefer it: it is exact.

| CLI | API request or MCP arguments |
| --- | --- |
| `clara-screen read-text --window 123` | `{"window":123}` |
| `clara-screen read-text --window 123 --crop 0,60,640,290` | `{"window":123,"crop":{"x":0,"y":60,"width":640,"height":290}}` |
| `clara-screen read-text --window 123 --crop shot:shot_ab12cd34ef56:40,80,600,300` | `{"window":123,"crop":{"shot":"shot_ab12cd34ef56","x":40,"y":80,"width":600,"height":300}}` |

Replace 123 with a native app window from `clara-screen windows`. The TypeScript API takes the same object as `session.readText(caller, options)`. The tool also runs as a `desktop_batch` step.

## The reply

```json
{"window":123,"region":{"x":0,"y":60,"width":640,"height":290},"scale":2,
 "columns":["text","x","y","width","height","confidence"],
 "lines":[["Outer quay",52,90,61,14,1],["42.75",299,89,31,17,1],["Ferry",437,90,34,14,0.5]],
 "generation":4,"ms":210}
```

`lines` are in reading order: rows from the top, and from the left within a row. Each line has its text, its box and the recognizer's confidence from 0 to 1. Boxes are whole window points from the window's top left, the same space as `crop` and as a `point:x,y` target, so the middle of a box is a place to click. `region` is the part of the window that was read and `scale` is the picture's pixels per point. `generation` works as it does for `desktop_ax` and `desktop_look`. `occluded: true` means other windows cover the region and the text may be what was last drawn.

A `crop` is spelled as `desktop_look` takes it. Besides window points it can be a rectangle in the pixels of an earlier `desktop_look` image of the same window: `{shot, x, y, width, height}` or `"shot:<id>:x,y,w,h"`. Then `region` and the boxes come back in that image's pixels too, under its `shot` id, ready for `shot:<id>:x,y` targets, and `scale` is that image's pixels per point. A rectangle that runs past the image is cut at its edge. The text is read from a new picture, not from the stored image. A shot of another window, or one taken before the window was resized, is refused as it is for a target.

A grid costs about 27 bytes a cell: a 1400 point wide window of one, about 125 cells with their row and column headers, came back as 162 lines in 4.3 KB.

## Accuracy and limits

Recognition is good, not exact. Check a code or an amount another way before acting on it.

- **Characters that look alike.** `0` and `O`, `1`, `l` and `I`, `5` and `S`, `8` and `B`, `2` and `Z` can be swapped, most often in codes that mix letters and digits, and the confidence is still 1. Language correction is off, so figures and codes are returned as drawn and never turned into words.
- **Latin and Cyrillic letters that are drawn the same.** `A`, `B`, `C`, `E`, `H`, `K`, `M`, `O`, `P`, `T`, `X`, `Y` and some small letters look the same in both alphabets, and the recognizer picks either. A Cyrillic one inside a word that is otherwise Latin, as in a code, is returned as the Latin letter. A word made of such letters alone is returned as it was read, because nothing tells the code `CB-5503` from the Russian `ТУ-154`. When you match a code like that against text from elsewhere, treat these letters as equal in both alphabets.
- **Small text in a wide picture.** A 1400 point wide window of 13 point text lost 2 of 126 cells in one pass. The same cells read from a 640 point wide crop lost none. When a read has to be complete, read crops no wider than about 50 times the text size, and overlap them.
- **Cells of a grid.** The recognizer often returns a right-aligned number and the text of the next cell as one line. Such a line is cut where a vertical rule runs through the gap between two words, so each cell comes back on its own. A pair it read as one word, with no space to cut at, is read again one side at a time, and a rule it took for a `|` at the start or end of a text is taken off. Without a rule between them, as in a table with no borders, two close cells can still come back as one line.
- **Clipped text** is read as far as it is drawn. A line cut by the edge of the crop can be misread, so leave a margin.
- A box made by the recognizer is a few points loose. Its middle is on the text.
- The picture is taken at the display's own resolution, up to 3840 pixels on its longer side. A minimized window is refused, as for `desktop_look`.
- A page attached over CDP without a native window is refused as `unavailable`. Read its DOM with `desktop_ax` or `desktop_cdp`.

A read takes a few hundred milliseconds. The first one after the helper starts takes longer.

## Permission and privacy

Reading text is looking. It uses the `observe.pixels` policy class, so a caller that may use `desktop_look` on a window may read its text, a hidden app is refused as `hidden_app`, and a profile that denies looking denies this. Check the decision with `clara-screen policy check --class observe.pixels --bundle <id>`. The helper needs Screen Recording, and a locked screen is refused as `locked`.

The picture is held in memory by the helper and is never written to disk. Recognition runs on the Mac and nothing is sent to a service. The text in the reply can reach model providers and client logs, as a screenshot can, and a hidden app's content can still appear inside another app's window. The audit record has the window, the app and the number of lines, never the text.

An installed helper from before this command refuses with `unavailable` and says it is older. Update the app.
