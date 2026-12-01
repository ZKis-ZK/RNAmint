# CGE integrity

RNA integrity from capillary gel electrophoresis (CGE) electropherograms, for mRNA, saRNA and circRNA.

**Live tool:** https://rnamint.com/cge/ (beta)  
**Written at:** University of Sheffield, RNA Manufacturing Innovation Team (RNA MINT)  
**Licence:** MIT, Copyright (c) 2026 The University of Sheffield (see `LICENSE`; it covers this folder only)

The user drops electropherogram CSV files exported from Agilent ProSize (Fragment Analyzer). The page finds the
peaks, fits them, and reports the share of the RNA signal that is in the main peak. Each fit is drawn over the
measured trace, so the user can check it and correct it.

## Privacy

The files are read and analysed in the browser. They are not uploaded. The page has a content security policy
that lets it download the analysis software (from this site and from the pinned Pyodide release on
cdn.jsdelivr.net) and blocks it from sending data to any other address. The page has no analytics.

## Files

| File | What it is |
|---|---|
| `index.html` | The page |
| `cge.css` | Styles of the tool (the header, footer and colours come from the site's `/styles.css`) |
| `app.js` | Page logic: file handling, table, plots, drag handles, exports |
| `worker.js` | Runs the Python analysis in a web worker with Pyodide |
| `cge_core.py` | The analysis. Plain Python, needs NumPy only. The same file runs in the browser and on a computer |
| `tests/test_cge_core.py` | Checks of the analysis on artificial traces |
| `LICENSE` | MIT licence |

## Method

For each trace:

1. **Axis.** The trace is analysed against the data point number, which is the migration time (ProSize exports
   the points evenly spaced in time). Peaks of one RNA species are close to Gaussian on this axis. Sizes (nt)
   are used to place the limits and to report the results.
2. **Lower marker.** It is found and left out. The signal dips just after the marker, so the window and the
   baseline stay above 100 nt (or half the main-peak size, for short RNA).
3. **Main peak.** The tallest peak after the lower marker, or the peak the user picked. Its size is P.
4. **Window.** From the end of the lower marker to 1.175 × P (3 × P for circRNA).
5. **Baseline.** A straight line through the quietest point between the lower marker and the main peak, and the
   quietest point just after the window. "Quietest" is the lowest 11-point average.
6. **Peak fitting (deconvolution with the heights kept).** Each peak is fitted with a Gaussian that is centred
   on the top of the peak, has the measured height of the top, and takes its width from the part of the peak
   above 40 % of its height. If one flank is more than 1.3 times wider than the other, the narrower flank is
   used. Peaks are fitted one at a time on what the other peaks leave, and this is repeated until it is stable.
   Shoulders are found in what the fitted peaks leave over, and are fitted without changing the peaks already
   fitted. Humps more than 3 times wider than the main peak are fragment smear: they are not fitted and stay
   in the total area.
7. **Integrity (%)** = area of the main-peak Gaussian ÷ total area of the baseline-corrected signal in the
   window × 100. Areas are taken over migration time.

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
- **Peak shape.** On RNA ladder peaks (225 peaks at 200, 500 and 1,000 nt), the fitted Gaussian holds about
  89 to 96 % of the peak area. A sample with no fragments therefore reads slightly below 100 %.
- **Robustness.** All 5,569 traces of the 465 size-axis exports in the archive are processed without error.
- **RNA type.** A second-peak rule alone would have guessed circRNA wrongly for about four in five samples,
  which is why it only adds a question mark.

### Known limits

- Fragments that run under the main peak count as main peak, because the measured height is kept.
- The width of a real peak at its base is larger than that of a Gaussian. This signal is counted as not fitted.
- Sizes above the top ladder size are extrapolated by ProSize. The analysis itself does not depend on them.
- circRNA: the tool cannot tell which peak is the circular form. The user picks the main peak.
- Exports with time on the x-axis are not analysed.

## Run it on a computer

```
python cge_core.py "2026 04 01 12H 11M Electropherogram.csv"
python tests/test_cge_core.py
```

To open the page locally, start a web server in the repository root (`python3 -m http.server`) and open
`http://localhost:8000/cge/`. Add `?demo` to the address to load the example data.

## Versions

The version number is `VERSION` in `cge_core.py`. It is shown on the page and written to every exported table.
Pyodide is pinned to one release in `app.js` (`PYODIDE_URL`).
