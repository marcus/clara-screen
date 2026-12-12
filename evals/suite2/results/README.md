# Benchmark baselines

These summaries preserve the recorded scores and timings. They omit host details, window titles, raw logs and screenshots. See the [Suite 2 scoring rules](../tasks.md) before comparing a new run.

## Suite 2, run 3, build `930a54b`

| Results | Score | What happened |
| --- | --- | --- |
| [Arm A, desktop automation](baseline-arm-a.json) | 6/8 | A consent prompt gated S02. Finder rename failed on S04. The original score includes S08 with deviations and unverified cleanup. |
| [Arm B, Dexter](baseline-arm-b.json) | 3/4 on the first attempt and after retry | All four cards had verified regions of interest. S01 missed twice. The five attempts averaged 29.73 FPS, or 28.46 distinct frames per second. |

Arm A logged 250 calls including preflight and 22 reports of taking focus. Arm B logged 101 calls plus one catalog request. None of the five model gestures took focus. Call timings measure time in the tools. Arm B computes FPS from model elapsed time, excluding warmup. Its primary score uses the JPEG capture offset and surface size to map pointer positions. The content-only score shows what happens if that mapping ignores cropping.

## [Suite 1 comparison](baseline-suite1-comparison.json)

| Tool | Tasks passed | Calls | Summed task time |
| --- | ---: | ---: | ---: |
| Clara Screen | 10/10 | 243 | 544.974 s |
| Clara Screen with Dexter | 4/4 | 86 | 272.325 s |
| Vercel agent-desktop 1.4.1 | 6/10 | 423 | 1,102.2 s |
| Codex native Computer Use | 6/10 | 114 | 2,117.163 s |

The Dexter run covered only T3, T4, T8 and T9. Dexter hit 3 of 10 gestures within those tasks. Codex ran earlier versions of T6 and T7, both gated. Its T3 cleanup overlapped other tasks, so the run took 1,148.109 s overall.

These runs used different agent models and tool interfaces. Task times include reasoning. Each tool counted focus differently. Clara Screen reported foreground requests, actual focus changes and restorations separately. Vercel counted successful headed calls, including pointer actions. Codex counted only confirmed changes and lacked a global focus check.
