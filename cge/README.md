# CGE integrity

RNA integrity from capillary gel electrophoresis (CGE) electropherograms, for mRNA, saRNA and circRNA.

**Live tool:** https://rnamint.com/cge/ (beta)  
**Written at:** University of Sheffield, RNA Manufacturing Innovation Team (RNA MINT)  
**Licence:** MIT, Copyright (c) 2026 The University of Sheffield (see `LICENSE`; it covers this folder only)

The user drops electropherogram CSV files exported from Agilent ProSize (Fragment Analyzer). The page finds the
peaks, fits them with one fixed method, and reports the share of the RNA signal that is in the main peak. Each
fit is drawn over the measured trace, so the user can check it and correct it.

## What the page offers

- **What the plot shows.** Three boxes switch the measured signal, the peak fitting and the ProSize peaks on and off.
- **ProSize peaks.** If the user adds the ProSize "Peak Table" CSV of a run next to its electropherogram file,
  the peaks that ProSize found are drawn on the plot and listed in a table. The peak table gives the limits of
  each peak; the shaded area is the signal between the limits, above a line that joins the trace at the limits
  (ProSize's own baseline is not in its export). The three layouts of the peak table that occur in the
  Sheffield archive are read (526 of 526 files).
- **Names and colours of peaks.** Each fitted peak has its own colour (the main peak is always the first colour,
  the others follow in order of size). The user can type a name for each peak. Names and colours are the same
  in the plot, its legend, the peak table and the downloads. A name does not change the analysis.
- **Downloads.** Results as an Excel file (sheets: Results, Peaks, ProSize peaks, Same sample name, Method) or
  as CSV; the plot as PNG, JPEG or TIFF, with title and legend, at 100 to 1200 dpi (PNG at 200 dpi unless
  changed). The picture is 169 mm wide at every resolution, so the resolution sets the number of pixels (1,333
  across at 200 dpi, 8,000 at 1200 dpi), and it is written into the file. The formats and the resolution are
  chosen in Settings and remembered in the browser. The Excel and TIFF files (LZW-compressed) are written by
  the page itself, without a library. The plot can also be saved as an SVG drawing (the same size in
  millimetres, text as text in Arial, no pixels), for editing in drawing software.

## Privacy

The files are read and analysed in the browser. They are not uploaded. The page has a content security policy
that lets it download the analysis software (from this site and from the pinned Pyodide release on
cdn.jsdelivr.net) and blocks it from sending data to any other address. The page has no analytics.

## Files

| File | What it is |
|---|---|
| `index.html` | The page |
| `cge.css` | Styles of the tool (the header, footer and colours come from the site's `/styles.css`) |
| `app.js` | Page logic: file handling, table, plots, drag handles, peak names, downloads (Excel, CSV, TIFF, PNG, JPEG) |
| `worker.js` | Runs the Python analysis in a web worker with Pyodide |
| `cge_core.py` | The analysis. Plain Python, needs NumPy only. The same file runs in the browser and on a computer |
| `tests/test_cge_core.py` | Checks of the analysis on artificial traces |
| `LICENSE` | MIT licence |

## Method (standard method, version 0.2.0)

Every trace is analysed with the same fixed rules. The numbers that define the method are constants at the top
of `cge_core.py`. A user who changes a setting gets results marked "custom settings" on the page, in the CSV
file and in the report.

For each trace:

1. **Axis.** The trace is analysed against the data point number, which is the migration time (ProSize exports
   the points evenly spaced in time). Sizes (nt) are used to place the limits and to report the results.
2. **Lower marker.** It is found and left out. Its end is the first low point after it, and 100 nt at the
   latest. The window and the baseline stay above 100 nt (or half the main-peak size, for short RNA).
3. **Main peak.** The tallest peak after the lower marker, or the peak the user picked. Its size is P.
4. **Window.** From the end of the lower marker to 1.175 × P (3 × P for circRNA).
5. **Baseline.** The straight line that lies under the trace (11-point average) and touches it at two points.
   Of all such lines it is the one that leaves the smallest area in the window: the side of a band stretched
   under the trace that passes under the middle of the window. It may touch the trace between the lower marker
   and twice the size at the window end. No part of the trace is below it, and it stays the same if the whole
   trace is offset or tilted. It is raised by 0.65 × the noise, because a line that touches a noisy trace from
   below runs that much too low. If the user moves a baseline point, the baseline is the straight line between
   the two points and is level outside them.
6. **Peak fitting (deconvolution with the heights kept).** Each peak is fitted with a two-sided Gaussian that
   is centred on the top of the peak and has the measured height of the top. Each side takes its width from
   the part of that flank above 40 % of the height; a flank counts up to 1.3 times the width of the other
   flank, because a much wider flank carries a shoulder. A peak of a single RNA species also has a tail towards
   later migration. Each peak gets this tail (height 0.0525 × the peak height, width 3.65 × the right-hand
   width, which adds 7 % to the area) as far as signal is left over there. Peaks are fitted one at a time on
   what the other peaks leave, and this is repeated until it is stable. Shoulders are found in what the fitted
   peaks leave over, and are fitted without changing the peaks already fitted. Humps more than 3 times wider
   than the main peak are fragment smear: they are not fitted and stay in the total area.
7. **Integrity (%)** = area of the main peak ÷ total area of the baseline-corrected signal in the window × 100.
   Areas are taken over migration time.

### Quality checks

The same checks are made on every trace. A trace that fails one is marked "Check"; the number is still shown.

| Check | Rule |
|---|---|
| Low signal | main peak lower than 100 RFU |
| Detector overloaded | 60,000 RFU or more at the main peak (the detector stops near 63,500 RFU) |
| Baseline not straight | the baseline is drawn a second way, touching the trace on both sides of the main peak; flagged if the total area changes by more than 10 % |
| Fit does not follow the peak | R² below 0.90 between the fitted peaks and the trace within ± 2 widths of the main peak |
| Main peak wider than the window | less than 50 % of the fitted main peak is inside the window |
| Integrity above 100 % | above 102 % |
| End of the trace, lower marker | the window is cut by the end of the trace, or fewer than 15 points are left to place the baseline |

Wells of one file with the same sample name and RNA type are listed together with their mean, standard
deviation and range. They are marked if they differ by more than 5 points or if their main peaks differ by
more than 10 % in size.

### RNA type

The type is guessed from the sample name first ("circ", "sa", "mRNA"), then from the main-peak size (7,000 nt or
more: saRNA). A separate second peak next to the main peak marks the sample as possible circRNA, with a
question mark. It does not change the type: in the Sheffield archive, most samples with such a peak are mRNA.
The user can set the type for one sample or for all samples.

### Checks made on the Sheffield Fragment Analyzer archive (December 2026)

- **Areas over time, not over size.** ProSize peak tables report a relative concentration for each peak. For
  4,513 peaks from 90 runs, areas taken over migration time agree with these values (correlation 0.98) much better than
  areas taken over size (0.89). Areas over size count large RNA too much and short fragments too little,
  because the size scale is stretched at large sizes.
- **Peak shape.** RNA ladder peaks of 347 plates (2,082 peaks from 200 to 3,000 nt) have a Gaussian core and a
  tail towards later migration. The tail constants were fitted to the 1,000 to 3,000 nt peaks. The fitted peak
  (two-sided Gaussian with tail) holds 97.6 % of the measured area of a ladder peak (median; 5th to 95th
  percentile 90 to 101 %). The Gaussian part alone holds 92.7 %.
- **Robustness.** All 5,569 traces of the 465 size-axis exports in the archive are processed without error
  (3,910 pass the checks, 605 are marked "Check", 583 have no peak, 471 are ladders).

### Version 0.2.0 compared with 0.1.0

Changes: the lower marker has a fixed latest end; the baseline is the touching line described above (0.1.0 used
the lowest 11-point averages on each side of the main peak, level outside them); each side of a peak has its
own width and the wider side is capped (0.1.0 switched to the narrower flank above a ratio of 1.3, which made
results jump); peaks have the ladder tail; new quality checks (overload, baseline not straight, smear).

| Test | 0.1.0 | 0.2.0 |
|---|---|---|
| Trace offset by 1 % and tilted by 2 % of the peak height: change of the result, 90th / 99th percentile of 400 archive traces | 3.2 / 20.1 points | 0.0 / 0.0 points |
| Noise of the trace added once more: change, 99th percentile | 4.6 points | 1.0 points |
| Fit level 35 % instead of 40 %: change, 99th percentile | 8.6 points | 2.4 points |
| Trace shifted by half a data point: change, 99th percentile | 4.5 points | 1.8 points |
| Wells with the same name on one plate (489 groups): range, median / 75th / 90th percentile | 1.6 / 3.8 / 10.4 points | 1.3 / 3.2 / 8.0 points |
| Archive traces reading above 100.5 % | 118 | 100 |
| 38 mRNA traces of the RNAbox integrated runs: mean integrity | 77.5 % | 80.4 % |
| The same traces, 19 duplicate pairs: difference within a pair, mean / median | 2.4 / 2.4 points | 2.7 / 2.4 points |

The duplicate pairs of the integrated runs do not agree better with 0.2.0. Their differences come from the
traces themselves (different loading and different amounts of fragments), not from the fitting.

### Known limits

- Fragments that run under the main peak count as main peak, because the measured height is kept.
- Signal just after the main peak counts as main peak up to the size of the ladder tail (7 % of the peak).
- A trace with a curved or stepped baseline cannot be described by one straight line. It is marked "Check".
- Sizes above the top ladder size are extrapolated by ProSize. The analysis itself does not depend on them.
- circRNA: the tool cannot tell which peak is the circular form. The user picks the main peak.
- Exports with time on the x-axis are not analysed.
- The checks on artificial traces use the same tail shape as the fit, so they do not test the tail constants.
  Those rest on the ladder peaks.

## Run it on a computer

```
python cge_core.py "2026 04 01 12H 11M Electropherogram.csv"
python tests/test_cge_core.py
```

To open the page locally, start a web server in the repository root (`python3 -m http.server`) and open
`http://localhost:8000/cge/`. Add `?demo` to the address to load the example data.

## Versions

The version number is `VERSION` in `cge_core.py`. The first two numbers name the method (0.2); the third number
changes when only the page changes (0.2.1: what the plot shows, ProSize peaks, peak names and colours, Excel
and TIFF downloads; 0.2.2: picture resolution of the plot download, compressed TIFF; 0.2.3: PNG at 200 dpi as the
standard picture; 0.2.4: plot download as SVG). It is shown on the page and written to every exported table.
Pyodide is pinned to one release in `app.js` (`PYODIDE_URL`). A change of the method changes the results, so
it gets a new version number, and samples that are to be compared should be analysed with the same version.
