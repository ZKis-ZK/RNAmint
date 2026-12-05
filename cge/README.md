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
- **Integrity definition.** Main peak with areas over size (standard, as in the RNAbox manuscript), main peak
  with areas over migration time, or the value from ProSize's peak table.
- **ProSize's peak table in three shares.** With the peak table loaded, the page and the downloaded results give
  ProSize's main peak, the peaks shorter than it and the peaks longer than it (percent of all its peaks).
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

## Method (standard method, version 0.4.0)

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
   and twice the size at the window end. It stays the same if the whole trace is offset or tilted.
   The line is then raised to the middle of the background: by 2.8 RFU for the slow ripple that the background
   of the instrument shows in blank wells, combined with 0.65 × the fast noise of the trace (the two are added
   as squares; in a ProSize export the fast noise is close to zero, because ProSize smooths it away). Points
   that ProSize has set to zero carry no background and are not changed. If the user moves a baseline point,
   the baseline is the straight line between the two points, level outside them, and nothing is raised.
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
   Areas are taken over size (nt), as in the RNAbox manuscript (see "Integrity definitions" below).

### Quality checks

The same checks are made on every trace. A trace that fails one is marked "Check"; the number is still shown.

| Check | Rule |
|---|---|
| Low signal | the background differs from well to well by about 2 RFU (per data point); flagged if this can move the integrity by more than 5 points (integrity × 2 RFU × the points of the window ÷ the total area). The number is given for every sample in the downloaded results |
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

### Integrity definitions (version 0.4.0)

The definition is a setting ("Integrity is"). The first is the standard; results with another one are marked
"custom settings".

| Definition | What it is | 38 traces of a 930-nt mRNA: mean | Two wells from one tube differ by (mean / largest) |
|---|---|---|---|
| Main peak, areas over size (standard) | fitted main peak ÷ all signal in the window, integrated over size (nt). The definition of the RNAbox manuscript (Section 2.4.2) | 88.8 % | 1.6 / 4.5 points |
| Main peak, areas over migration time | the same, integrated over migration time (the standard of 0.1 to 0.3) | 81.7 % | 2.8 / 7.7 points |
| ProSize peak table, without shorter peaks | 100 % − relative concentration of all peaks shorter than the main peak, read from the Peak Table file; no value without it | 91.9 % | 2.8 / 8.6 points |
| For comparison: the manuscript's own Gaussian fit | deposited values / the method rebuilt from the manuscript's Methods text | 89.1 % / 89.0 % | 2.0 / 6.5 and 1.7 / 4.1 points |

- **The axis was the whole difference.** With areas over size the tool agrees with the manuscript's values
  (mean difference −0.2 points, RMS 1.7). The window, the baseline and the peak model differ from the
  manuscript's (window from the lower marker instead of 0.285 × the main-peak size, touching-line baseline,
  height-kept peak with a tail), and change the mean by less than a point.
- **What the axis does.** The export is evenly spaced in migration time, and short RNA runs close together in
  size: near 150 nt a data point covers 0.7 nt, near 1,000 nt about 6 nt. Over size, a fragment of 150 nt
  therefore counts about 9 times less against a 1,000-nt main peak than over time. Over time each fragment
  counts by its mass, which is what ProSize's concentrations report (see the archive checks above). Small
  fragments are still inside the window with both axes.
- **Repeats agree better over size**, because the signal far below the main peak, where the background and
  ProSize's own baseline differ from well to well, counts less. In the archive, wells with the same name on
  one plate (452 groups above 1,000 RFU) have a range of 1.0 points (median; 5.8 at the 90th percentile) over
  size and 1.2 (7.2) over time; for saRNA 1.8 against 2.9.
- **Archive, over size minus over time** (4,510 traces, medians): mRNA of 600 to 1,500 nt +3.0 points, 1,500 to
  3,000 nt +5.0, 3,000 to 6,000 nt +6.6, saRNA +5.9 (a tenth of the saRNA traces rise by 29 points or more),
  circRNA of 1,500 to 3,000 nt −2.4.
- **Above the ladder.** Sizes above 6,000 nt are extrapolated by ProSize. Over size, the result for saRNA
  depends on that extrapolation; over time it does not.
- A clean artificial peak on the archive's blank traces reads 99.8 to 100.5 % at every height from 300 to
  10,000 RFU with the standard definition.

### The background of the instrument (version 0.3.0)

(The numbers of this section were measured with areas over migration time, the standard of 0.3.)


Blank wells are not flat. In 323 blank wells of 119 plates the exported signal ripples slowly by a few RFU.
A line that touches such a trace from below leaves an area above it: 2.8 RFU per data point on average (median;
single wells differ by about 2 RFU, and the blank wells of one plate predict each other no better than this
one value does). Version 0.2 counted this area as RNA, so weak samples read too low. A clean artificial peak
added to each of these blank traces read:

| Height of the clean peak | 0.2 (mRNA 1,040 nt / saRNA 9,500 nt) | 0.3.0 |
|---|---|---|
| 600 RFU | 92.5 / 86.8 % | 100.6 / 97.9 % |
| 1,200 RFU | 96.2 / 93.0 % | 100.4 / 99.1 % |
| 2,500 RFU | 98.2 / 96.6 % | 100.2 / 99.6 % |
| 5,000 RFU | 99.1 / 98.3 % | 100.2 / 99.9 % |

(medians; 100 % is the right answer). The spread between wells stays: at 1,200 RFU the middle 80 % of the blank
wells give 96 to 102 % for the mRNA and 89 to 102 % for the saRNA. This is what the low-signal check reports.

On the archive (4,514 traces) results change by +0.3 points for main peaks above 5,000 RFU (62 % of the traces),
+1.2 between 2,500 and 5,000 RFU, +1.9 between 1,200 and 2,500 RFU, +3.2 between 600 and 1,200 RFU and +5.7
between 300 and 600 RFU (medians). 9 % of the traces carry the low-signal mark (5 % with the old rule of 100 RFU).

### Technical replicates and ProSize values (December 2026)

For the 38 mRNA traces of the RNAbox integrated runs (a 930-nt mRNA, 19 samples) the team's records show that
each pair of wells was filled from the same tube. They are technical replicates, so their differences measure
the method and the instrument, not the samples.

| | This tool 0.2 | 0.3.0 | 0.4.0 | ProSize peak tables | Gaussian fit of the manuscript |
|---|---|---|---|---|---|
| Mean integrity | 80.4 % | 81.7 % | 88.8 % | 91.9 % | 89.1 % |
| Difference within a pair, mean / median / largest | 2.7 / 2.4 / 9.4 points | 2.8 / 2.5 / 7.7 | 1.6 / 1.3 / 4.5 | 2.8 / 2.2 / 8.6 | 2.0 / 1.4 / 6.5 |
| Change of the result with the peak height, within pairs | +2.9 points per e-fold | +1.6 | +0.9 | −1.0 | +1.3 |

- **The ProSize values** are 100 % minus the relative concentration of all peaks shorter than the main peak in
  the peak table, after peaks that ProSize had missed were added by hand. All 38 values are reproduced from the
  peak tables to 0.2 points. The page now shows these shares when the peak table is loaded.
- **Why 0.2 and 0.3 read about 10 points lower than ProSize.** ProSize integrates each marked peak above a line from valley to
  valley, so signal between the peaks is not counted, and peaks longer than the main peak count as intact RNA.
  This tool counts all signal in the window (over migration time, 13 to 28 % of it lies outside the fitted
  peaks in these traces) and counts only the part of the main peak that has the shape of a single RNA species.
- **With areas over migration time the replicates do not agree better than with ProSize.** Part of the difference is in the export: with
  "baseline valley to valley" switched on, ProSize sets stretches of the trace to zero, at different places in
  the two wells of a pair. The well with more zeroed points before the main peak reads higher (correlation 0.6
  within pairs). The tool cannot undo this. Most of the difference between replicates comes from the smear far
  below the main peak: with the window starting at half the main-peak size the mean difference is 1.7 points.
- The manuscript's Gaussian method, rebuilt from its Methods text, gives 89.0 % on these traces (RMS 0.6 points
  from the deposited values). It integrates over size; that is the difference from 0.2 and 0.3.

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

The duplicate pairs of the integrated runs do not agree better with 0.2.0. See "Technical replicates and
ProSize values" above for what was learnt about them later.

### Known limits

- Fragments that run under the main peak count as main peak, because the measured height is kept.
- Signal just after the main peak counts as main peak up to the size of the ladder tail (7 % of the peak).
- A trace with a curved or stepped baseline cannot be described by one straight line. It is marked "Check".
- The input is ProSize's export, which already has ProSize's own baseline taken off. With "baseline valley to
  valley" on, ProSize removes part of a fragment smear, differently from well to well.
- The background value (2.8 RFU) was measured on one instrument and on exports smoothed by ProSize.
- Weak samples are corrected on average only: single wells differ, as the low-signal check reports.
- Sizes above the top ladder size (6,000 nt) are extrapolated by ProSize. The peak fitting does not depend on
  them, but areas over size do: for saRNA the standard definition depends on the extrapolation.
- Over size, short fragments count less than by their mass (see "Integrity definitions").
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

The version number is `VERSION` in `cge_core.py`. The first two numbers name the method (0.4: areas over size
as in the RNAbox manuscript, integrity definition as a setting; 0.3: baseline raised to the middle of the
background, new low-signal check; both of 5 December 2026; 0.2 before); the third number
changes when only the page changes (0.2.1: what the plot shows, ProSize peaks, peak names and colours, Excel
and TIFF downloads; 0.2.2: picture resolution of the plot download, compressed TIFF; 0.2.3: PNG at 200 dpi as the
standard picture; 0.2.4: plot download as SVG). It is shown on the page and written to every exported table.
Pyodide is pinned to one release in `app.js` (`PYODIDE_URL`). A change of the method changes the results, so
it gets a new version number, and samples that are to be compared should be analysed with the same version.
