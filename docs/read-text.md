# Reading drawn text on macOS

Use `desktop_read_text` for text that accessibility does not expose: a spreadsheet grid drawn on a canvas, a chart, a terminal or code editor in an Electron app, a PDF page, a remote desktop view. The helper takes a picture of the window, recognizes the text with Apple's Vision framework on the Mac and returns the lines. Where `desktop_ax` has the text, prefer it: it is exact.

| CLI | API request or MCP arguments |
| --- | --- |
| `clara-screen read-text --window 123` | `{"window":123}` |
| `clara-screen read-text --window 123 --crop 0,60,640,290` | `{"window":123,"crop":{"x":0,"y":60,"width":640,"height":290}}` |
| `clara-screen read-text --window 123 --crop shot:shot_ab12cd34ef56:40,80,600,300` | `{"window":123,"crop":{"shot":"shot_ab12cd34ef56","x":40,"y":80,"width":600,"height":300}}` |
| `clara-screen read-text --window 123 --languages ja-JP,ko-KR` | `{"window":123,"languages":["ja-JP","ko-KR"]}` |

Replace 123 with a native app window from `clara-screen windows`. The TypeScript API takes the same object as `session.readText(caller, options)`. The tool also runs as a `desktop_batch` step.

## The reply

```json
{"window":123,"unit":"window points","region":{"x":0,"y":60,"width":640,"height":290},"scale":2,
 "columns":["text","x","y","width","height"],
 "lines":[["Outer quay",52,90,61,14],["42.75",299,89,31,17],["Ferry",437,90,34,14]],
 "generation":4,"ms":210}
```

`lines` are in reading order: rows from the top, and from the left within a row. Each line has its text and its box. Boxes are whole window points from the window's top left, the same space as `crop` and as a `point:x,y` target, so the middle of a box is a place to click. `unit` names that space, so the numbers are not taken for the pixels of a picture. `region` is the part of the window that was read and `scale` is the picture's pixels per point. `generation` works as it does for `desktop_ax` and `desktop_look`. `occluded: true` means other windows cover the region and the text may be what was last drawn. `dropped`, when it is there, counts rows the helper sent that were not a text and the four numbers of its box: they are left out of `lines`, and a count above zero is a fault worth reporting.

A `crop` is spelled as `desktop_look` takes it. Besides window points it can be a rectangle in the pixels of an earlier `desktop_look` image of the same window: `{shot, x, y, width, height}` or `"shot:<id>:x,y,w,h"`. Then `unit` is `shot pixels`: `region` and the boxes come back in that image's pixels too, under its `shot` id, ready for `shot:<id>:x,y` targets, and `scale` is that image's pixels per point. A rectangle that runs past the image is cut at its edge, and the reply has `cut: true`. One that is under a point each way is refused. The text is read from a new picture, not from the stored image. A shot of another window, or one taken before the window was resized, is refused as it is for a target.

A grid costs about 24 bytes a cell: a 1400 point wide window of one, about 125 cells with their row and column headers, came back as 162 lines in 3.9 KB.

## Scripts and languages

A read takes Latin and Cyrillic text. In renders of labels and sentences in 18 languages, 45 of the texts were in the nine languages written in those two scripts. At 20 and 26 pixel type 41 and 42 of them came back as drawn, and 39 at 13 pixels. What went wrong was one character at a time: the dotted capital `İ` of Turkish read as `i`, `º` as `°`, an accent lost at the smallest size.

No other script is read. Chinese, Japanese, Korean, Thai, Arabic, Greek, Hebrew and Hindi text comes back as a few Latin letters and signs, or not at all.

Pass `languages` for the first five of those: the languages to expect, most likely first, as the recognizer names them, such as `ja-JP`, `zh-Hans`, `zh-Hant`, `ko-KR`, `th-TH` and `ar-SA`. The recognizer then works out the script of each line and reads it in that script. It can read scripts you did not name, but short labels can be mistaken for a different script. In a synthetic timetable, Vision read a short Japanese destination as Korean when only Korean was named. Include the languages you expect and check short labels against the image. Latin and Cyrillic are still read. In the same renders the Japanese, Chinese, Korean and Thai texts then came back as drawn, 4 or 5 of 5 in each language, and 2 to 4 of 5 in Arabic.

Leave `languages` out for a window of Latin text. A read with it took from a tenth to two fifths longer, and it can turn a lone Latin letter into a character of another script: 5 of 16 pictures of Latin text came back with one.

A name the recognizer does not know is refused as `bad_request`, with the names it does know. Those depend on the macOS version. Greek, Hebrew and Hindi were not among them when this was written, so text in those comes back wrong with `languages` too.

Nothing in the reply tells a script that was read from one that was not: text in a script that is not read comes back as Latin letters like any other line. The reply carries no confidence. The recognizer gives 1 to nearly every line, right or wrong, and it gave 0.3 or 0.5 to lines it had read right in Japanese, Chinese, Thai and Arabic.

## Accuracy and limits

Recognition is good, not exact. Check a code or an amount another way before acting on it.

- **Characters that look alike.** `0` and `O`, `1`, `l` and `I`, `5` and `S`, `8` and `B`, `2` and `Z` can be swapped, most often in codes that mix letters and digits, and nothing in the reply marks such a line. Language correction is off, so figures and codes are returned as drawn and never turned into words.
- **Latin and Cyrillic letters that are drawn the same.** `A`, `B`, `C`, `E`, `H`, `K`, `M`, `O`, `P`, `T`, `X`, `Y` and some small letters look the same in both alphabets, and the recognizer picks either. A Cyrillic one inside a word that is otherwise Latin, as in a code, is returned as the Latin letter. A word made of such letters alone is returned as it was read, because nothing tells the code `CB-5503` from the Russian `ТУ-154`. When you match a code like that against text from elsewhere, treat these letters as equal in both alphabets.
- **Small text in a wide picture.** A 1400 point wide window of 13 point text lost 2 of 126 cells in one pass. The same cells read from a 640 point wide crop lost none. When a read has to be complete, read crops no wider than about 50 times the text size, and overlap them.
- **Too few pixels.** Small type needs about two pixels a point. At one pixel a point a grid of 13 point type lost three more of its 126 cells than at two, among them a `10,767` that came back as `10.767`. `scale` in the reply is the pixels a point of the picture that was read. The picture is taken at the display's own resolution, but no larger than 3840 pixels on its longer side: a larger window is scaled down to that, and `scale` comes back under the display's. A crop no larger than that is read at the display's own pixels, so read such a window in crops. On a display with one pixel a point there are no more pixels to get: check a figure another way, or have the app draw the text larger.
- **Text in columns.** Lines come back by rows across the whole region. Two columns of prose side by side come back interleaved: the first line of the left column, the first of the right, the second of the left. Read each column from its own crop.
- **Cells of a grid.** The recognizer often returns a right-aligned number and the text of the next cell as one line. Such a line is cut where a vertical rule stands in the blank between two of its words, so each cell comes back on its own, in the first and the last row of a table too. A cut never loses or changes a character that was read: it falls between words, and a line or a shade drawn behind text, such as the margin guide of an editor or the grid line of a chart, is no border. Two cells read as one word, with no space to cut at, are read again one side at a time, and the two readings stand only when together they are the word that was read first. A `|` that was never typed is left out: a rule read as a character, or a bar the recognizer added where nothing is drawn. One that was typed stays. Without a rule between them, as in a table with no borders, two close cells can still come back as one line, and so can cells written from the right, as in Arabic or Hebrew.
- **Clipped text** is read as far as it is drawn. A line cut by the edge of the crop can be misread, so leave a margin.
- A box made by the recognizer is a few points loose. Its middle is on the text.
- A minimized window is refused, as for `desktop_look`.
- A page attached over CDP without a native window is refused as `unavailable`. Read its DOM with `desktop_ax` or `desktop_cdp`.

## Cost

A read takes a few hundred milliseconds, and the first one after the helper starts takes longer. The recognizer takes one picture at a time, so reads sent together wait on each other: four at once took from 160 to 632 ms each, and each held one of the helper's 16 workers while it waited. Send reads one after another.

A crop is no cheaper to take than the whole window: the window is captured at the display's pixels and the crop is cut from that, so three crops of a window capture it three times. What a crop saves is recognition time and the size of the reply.

## Permission and privacy

Reading text is looking. It uses the `observe.pixels` policy class, so a caller that may use `desktop_look` on a window may read its text, a hidden app is refused as `hidden_app`, and a profile that denies looking denies this. Check the decision with `clara-screen policy check --class observe.pixels --bundle <id>`. The helper needs Screen Recording, and a locked screen is refused as `locked`.

The picture is held in memory by the helper and is never written to disk. Recognition runs on the Mac and nothing is sent to a service. The text in the reply can reach model providers and client logs, as a screenshot can, and a hidden app's content can still appear inside another app's window. The audit record has the window, the app and the number of lines, never the text.

An installed helper from before this command refuses with `unavailable` and says it is older. Update the app.
