# Reaction board

One page that times how long it takes from a target lighting up to a press on it. The page keeps the clock, so the same run can be made by a person, by a script, or by a model that drives a tool, and each can be read the same way.

No row of results is published here yet: none exists from a run of ours. This folder holds the page, the script that reads its logs, and the method.

## The page

`index.html` is one file. It loads nothing and sends nothing, so it opens from disk.

- A board of 16 by 16 cells, each 40 CSS pixels a side. One cell is lit at a time, in blue.
- The places of the targets follow from a seed and nothing else, so a seed gives every runner the same sequence. A target is never in the cell of the one before it.
- A run lasts 60 seconds from the frame that lights its first target. `Start` begins it. `Stop` ends it early, and the log then says that it was stopped.

The fragment of the address sets the run:

```
index.html#seed=1&render=dom&mode=serial&seconds=60&by=hand
```

| Key | Values | What it sets |
|---|---|---|
| `seed` | a whole number, 1 unless given | where the targets are, and how long the blanks of a random run last |
| `render` | `dom` or `canvas`, `dom` unless given | how the board is drawn |
| `mode` | `serial` or `random`, `serial` unless given | when the next target is lit |
| `seconds` | 1 to 3600, 60 unless given | how long the run lasts |
| `by` | a short word of the runner's own, `unlabelled` unless given | what is in the loop of this run; it goes into the log |

Two renderings, reported apart:

- **`dom`**: each cell is a button. The lit one is named `Target`, the others `Cell`. A tool that reads the structure of a page can find the target without looking at it.
- **`canvas`**: the board is one canvas, named `Board`. The target is there as pixels only, and nothing else in the page says where it is until the run is over.

Two modes, reported apart:

- **`serial`**: the next target is lit on the frame after a hit.
- **`random`**: after a hit the board stays blank for 500 to 1500 ms, a length that follows from the seed.

A press while nothing is lit is a **false start**, in either mode: in a random run that is a press in the blank, and in any run a press between `Start` and the first target. A press anywhere but on the lit cell while one is lit is a **miss**, and the target stays.

### What a seed does not hide

A seed is in the address, and the page's code is in the page. A runner that reads both can work out where every target of a run will be, and in a random run when: the blank is counted from the press that the page heard. Nothing in the page prevents that. So a row of results says what its runner was given, and a runner that was told the sequence is a row of its own.

## The clock

The page reads one clock for everything, the browser's `performance.now()`, whose time an event's `timeStamp` is in as well.

- **Target on** is the time read in the animation frame that paints the target.
- **A press** is the `timeStamp` of a `pointerdown`. A `click` is written down too. One that only ends its own `pointerdown` is marked `paired` and is not judged a second time. One that comes alone is a press of its own: a press through accessibility or from the keyboard can arrive as a click with no `pointerdown` before it. Only the main button presses.
- **The reaction time** of a hit runs from its target's frame to the press.
- A press is judged by its time and not by when the page came to hear it. One made before its target was lit is a false start, though the target is lit by the time the page hears of it. One made at or after the end of the run is not counted, and a press on `Stop` at that time stops nothing: the run ended at its time.

What that clock cannot say: a target is lit on a frame, so its time is known to within one frame of the display, and the browser rounds its timer. A window that is covered or hidden may not be painted at all, and the page then lights nothing until it is. The log shows both: how many frames the page painted in each second of the run and its longest wait for one, whether the page was in view and had the keyboard when the run began, and each time it was hidden or lost the keyboard after that.

Beside the board a strip of 12 squares shows the number of the frame in binary, its last 12 bits with the lowest on the left, and a counter shows the hits. The log gives the same frame numbers, so a frame of a screen recording can be matched to the log.

## The log

When a run ends the page shows its counts and offers the log as JSON, to save or to copy. Nothing leaves the page.

| Field | What it holds |
|---|---|
| `page`, `version` | `"reaction"` and the format of the log, 1 |
| `config` | the run as the page read it: `seed`, `render`, `mode`, `seconds`, `by`, and the page's own `size` (cells a side), `cell` (CSS pixels) and `blankMs` (the shortest and the longest blank) |
| `env` | the browser's `userAgent` and `devicePixelRatio` |
| `startedAt`, `endedAt` | the frame that lit the first target, and the end of the run. `startedAt` is null for a run that was stopped before its first target |
| `complete` | true for a run that ended at its time, false for one that was stopped |
| `counts` | `targets`, `hits`, `misses`, `falseStarts` |
| `frames` | `count`, `longestMs` and `perSecond`: the frames painted in each second of the run, from the one that lit the first target |
| `events` | everything the page heard, in the order it heard it |

Times are milliseconds on the page's clock. The events:

| `type` | Fields beside `t` |
|---|---|
| `start` | `visibility` and `focused`: whether the page was in view and had the keyboard |
| `target` | `frame`, `n` (its number, from 0), `cell`, and in a random run `blank`, the blank before it in milliseconds |
| `pointerdown` | `frame`, `x`, `y`, `cell`, `button`, `trusted`, `verdict`, and on a hit `n` |
| `click` | `frame`, `x`, `y`, `cell`, `detail`, `trusted`, `verdict`, and on a hit `n` |
| `visibility` | `state` |
| `focus`, `blur` | none |
| `end` | `why`: `time` or `stopped` |

`frame` is the number of an animation frame, counted from the page's first: for a target the frame that painted it, for a press the last frame before the page heard it, so that what the press changed is painted in the next one. `x` and `y` are CSS pixels from the board's top left corner. `cell` counts from 0 along the rows, and is -1 off the board. `trusted` is the browser's own word for whether an event came from input it was given: it is false for an event that a script in the page made. `verdict` is what the page made of a press:

| `verdict` | Counted | What it was |
|---|---|---|
| `hit` | yes | a press on the lit cell |
| `miss` | yes | a press anywhere else while a cell was lit |
| `false_start` | yes | a press while nothing was lit |
| `paired` | no | a click that ended its own `pointerdown` |
| `control` | no | a press on `Start`, `Stop` or the rest of the side column |
| `idle` | no | a press before the run, or at or after its end |
| `other_button` | no | a `pointerdown` of another button than the main one |

## Reading logs

```sh
node evals/reaction/analyze.mjs runs/*.json          # a line a run, then a line for the runs that belong together
node evals/reaction/analyze.mjs runs/*.json --json   # the same as data, with every reaction time
```

For each run:

| Number | What it is |
|---|---|
| clicks a minute | hits, over the time the run lasted |
| median | the middle reaction time of the hits; the mean of the two middle ones where their count is even |
| p95 | the 95th percentile by nearest rank: the smallest reaction time that at least 95 in 100 of the hits do not exceed |
| mean | the mean reaction time of the hits |
| miss rate | misses among the presses that came while a target was lit |
| false-start rate | presses that came while nothing was lit, among all presses of the run |

A run that was stopped early is marked, and its clicks a minute are over the time it did run. A run says so where some of its presses were events made by a script in the page, and where the page was out of view as it began or at some time during it. A file that is not a log of this page, or whose counts are not those of its events, is refused.

Runs are taken together only where they have one rendering, one mode and one runner (`by`): the line gives each run's clicks a minute, and the reaction times and rates of all their presses. Runs that differ in any of the three are never added up. That line also says whether the runs are enough for a row of results:

- **`serial`**: 5 complete runs.
- **`random`**: 200 hits, so that the 95th percentile rests on more than a handful of them.

## A run by hand

This is also the check of the page itself: a person's times should come out as a person's.

1. Open `index.html` with the fragment of the run and `by=hand`, in a window in front, at the browser's own zoom. The whole board has to be in view.
2. Start a screen recording of the window, at the display's refresh rate where the recorder can.
3. Press `Start`, and press each target as it lights until the run ends.
4. Save the log. The page names the file by rendering, mode, runner and seed: add the number of the run.
5. Stop the recording. For a few hits, find the frame of the recording where the target appears and the one where the hit counter moves. The strip should read the target's `frame` in the first, and the hit's `frame` plus one in the second. The time between the two should agree with the log's reaction time as closely as the frames of the recording allow.
6. Reload the page for the next run.

## A row of results

A row is the runs of one rendering, one mode and one runner that `analyze.mjs` calls enough. For `serial` take one seed a run, counted up from 1, and report each run's clicks a minute beside the reaction times of all of them. For `random` a longer run takes `seconds`.

With each row write down what a reader needs to weigh it:

- what was in the loop, which is the row's `by`: a person, a script with no model, a model that calls a tool for each press, a model that is shown pixels only, or a pointer model. A row is never given without it;
- what the runner was given: the page alone, or the seed and the page's code as well;
- the browser and its version, the display's refresh rate and scale, and whether the window was in front, behind another window, or hidden;
- how each press reached the page: a pointer event, a press through accessibility, an event sent over the browser's own debugging protocol, or an event made by a script in the page;
- what else the machine was doing during the run.

Drop no run without saying so, and keep the logs with the row.

## Tests

`evals/runner/reaction.test.ts` runs with `npm test`. It checks the script on logs written by hand, and the page itself in a headless browser: that one seed lights the same cells in both renderings, that scripted presses give the counts the script returns, that a press in a blank is a false start, that a click that comes alone is a press, and that a run ends at its time. The tests that open the page are skipped where no browser is found.
