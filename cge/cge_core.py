"""RNA integrity from capillary gel electrophoresis (CGE) electropherograms.

Reads electropherogram CSV files exported from the Agilent ProSize software
(Fragment Analyzer), finds the peaks of each trace and calculates the share of
the total RNA signal that belongs to the main peak.

The same file runs in the browser (through Pyodide, at rnamint.com/cge) and in
ordinary Python. It needs NumPy only.

Method, for each trace:

  1. The trace is analysed against the data point number. The detector reads at
     a fixed rate, so the data point number is the migration time. Peaks of a
     single RNA species are close to Gaussian on this axis. Sizes (nt) are used
     to place the limits and to report the results.
  2. The lower marker is found and left out.
  3. The main peak is the tallest peak after the lower marker (or the peak the
     user picked). Its size is P.
  4. The analysis window runs from window_lower x P to window_upper x P.
  5. The baseline is the straight line that touches the trace from below. It
     does not change if the whole trace is offset or tilted. It is then raised
     by BACKGROUND_RIPPLE (2.8 RFU), to the middle of the slow ripple that the
     background of the instrument shows in blank wells, so that the background
     of a weak sample does not count as RNA.
  6. Each peak in the window is fitted with a peak shape that keeps the
     measured height of the peak: a Gaussian centred on the apex, with the apex
     height and a width taken from the top part of the peak, plus the small
     tail towards later migration that single RNA species show on this
     instrument (measured on RNA ladder peaks). Peaks are fitted one at a time
     after subtracting the others, and this is repeated until the result is
     stable (deconvolution of overlapping peaks).
  7. Integrity (%) = area of the main peak / total area of the
     baseline-corrected signal in the window x 100. Areas are taken over size
     (nt), as in the RNAbox manuscript; with the setting area_axis = "time"
     they are taken over migration time, which weighs each fragment by its
     mass as ProSize's concentrations do.
  8. Fixed quality checks flag the traces that need a look.

Copyright (c) 2026 The University of Sheffield. MIT licence (see LICENSE).
"""

import csv
import io
import json
import math
import re

import numpy as np

VERSION = "0.4.0"      # first two numbers: the method; third number: page features only

RNA_TYPES = ("mRNA", "saRNA", "circRNA")

# Analysis window as multiples of the main-peak size P, for each RNA type.
# A lower limit of 0 means: from the end of the lower marker.
TYPE_PRESETS = {
    "mRNA": {"window_lower": 0.0, "window_upper": 1.175},
    "saRNA": {"window_lower": 0.0, "window_upper": 1.175},
    "circRNA": {"window_lower": 0.0, "window_upper": 3.0},
}

DEFAULT_SETTINGS = {
    "rna_type": "auto",          # "auto", "mRNA", "saRNA" or "circRNA"
    "window_lower": None,        # multiple of P; None = preset of the RNA type
    "window_upper": None,        # multiple of P; None = preset of the RNA type
    "area_axis": "size",         # "size": areas over size (nt), as in the RNAbox manuscript; "time": over migration time (data points)
    "fit_neighbours": True,      # fit the other peaks in the window as well
    "peak_prominence": 5.0,      # a peak counts if it stands out by this % of the main peak
    "fit_level": 40.0,           # the width is fitted to the part of the peak above this % of its height
    "peak_tail": True,           # peaks have the tail of a single RNA species (False: Gaussian only)
    "max_peaks": 8,              # largest number of peaks fitted in one window
    "min_size_nt": 0.0,          # ignore everything below this size (0 = end of the lower marker)
    "min_peak_rfu": 30.0,        # traces whose tallest peak is lower than this have no peak
    "skip_names": ["ladder"],    # traces with one of these words in the name are not analysed
    "flag_fit_r2": 0.90,         # flag if the Gaussian follows the main peak (centre +/- 2 sigma) worse than this
}

# Fixed parts of the method. They are the same for every sample and are not settings.
LM_SEARCH_NT = 40.0      # the lower marker (15 nt) is looked for below this size
LM_TAIL_NT = 100.0       # the lower marker has ended by this size; the baseline stays above it
BASELINE_SMOOTH = 11     # data points averaged before the baseline is placed
BASELINE_REACH = 2.0     # the baseline may touch the trace up to this multiple of the size at the window end
BASELINE_MIN_POINTS = 15 # shortest stretch on one side of the main peak that can hold the baseline
BASELINE_NOISE_LIFT = 0.65  # a line that touches a noisy trace from below runs this multiple of the noise too low
# The background of the instrument is not flat: in blank wells it ripples slowly by a few RFU, and a line that
# touches it from below runs under its middle. Measured on 323 blank wells of 119 plates (ProSize exports):
BACKGROUND_RIPPLE = 2.8  # RFU that the baseline is raised by, so that a blank well has no area left on average
BACKGROUND_SPREAD = 2.0  # RFU by which single blank wells differ from that value (about the 10th to 90th percentile)
CLIPPED_RFU = 0.005      # ProSize writes two decimals: a signal below this is one that ProSize has set to zero
FLANK_RATIO = 1.3        # the wider flank of a peak counts up to this multiple of the narrower one
SHOULDER_FRACTION = 0.10 # a shoulder is fitted if it is taller than this share of the main peak
MAX_WIDTH_RATIO = 3.0    # humps wider than this multiple of the main-peak width are smear, not peaks

# Peak shape of a single RNA species: a two-sided Gaussian plus a tail towards
# later migration. Measured on the RNA ladder peaks of 347 plates: the tail
# adds 7 % to the area of the peak.
TAIL_HEIGHT = 0.0525     # height of the tail part, relative to the peak height
TAIL_WIDTH = 3.65        # width of the tail part, relative to the width of the right-hand side

# Quality checks
OVERLOAD_RFU = 60000.0   # the detector stops near 63,500 RFU
CHECK_BASELINE_DOUBT = 10.0  # flag if the two ways of drawing the baseline differ by more than this % of the total area
CHECK_MAIN_SHARE = 50.0      # flag if less than this % of the main peak lies inside the window
CHECK_INTEGRITY_ABOVE = 102.0  # flag if the integrity is above this %; clean peaks read 100 % give or take 2
CHECK_BACKGROUND = 5.0       # flag if the background of the instrument can move the integrity by more than this many points


# ----------------------------------------------------------------------------
# Reading ProSize files
# ----------------------------------------------------------------------------

def _to_float(text, decimal_comma):
    text = text.strip()
    if text == "":
        return math.nan
    if decimal_comma:
        text = text.replace(".", "").replace(",", ".") if text.count(",") == 1 else text
    try:
        return float(text)
    except ValueError:
        return math.nan


def split_trace_name(column_name):
    """'A7: RB2' -> ('A7', 'RB2'). Names without a well give ('', name)."""
    name = column_name.strip()
    match = re.match(r"^\s*([A-Ha-h]\d{1,2})\s*:\s*(.*)$", name)
    if match:
        return match.group(1).upper(), match.group(2).strip()
    return "", name


def parse_prosize_csv(text, file_name=""):
    """Read one ProSize electropherogram export.

    Returns a dict with:
      axis      "size_nt", "size_bp" or "time"
      axis_label the header of the first column
      x         NumPy array of the first column
      traces    list of dicts with column, well, sample and y (NumPy array)
    Raises ValueError with a plain message if the file cannot be used.
    """
    if text.startswith("﻿"):
        text = text[1:]
    lines = [line for line in text.splitlines() if line.strip() != ""]
    if len(lines) < 10:
        raise ValueError("The file has too few rows to be an electropherogram export.")
    header_line = lines[0]
    counts = {d: header_line.count(d) for d in (",", ";", "\t")}
    delimiter = max(counts, key=counts.get)
    if counts[delimiter] == 0:
        raise ValueError("No columns found. Export the electropherogram from ProSize as a CSV file.")
    rows = list(csv.reader(io.StringIO("\n".join(lines)), delimiter=delimiter))
    header = [h.strip() for h in rows[0]]
    body = rows[1:]
    decimal_comma = delimiter == ";" and any("," in cell for cell in body[0])

    first = header[0].lower()
    if "size" in first and "bp" in first:
        axis = "size_bp"
    elif "size" in first:
        axis = "size_nt"
    elif "time" in first:
        axis = "time"
    else:
        raise ValueError(
            'The first column is "%s". It should be "Size (nt)". In ProSize, export the '
            "electropherogram with the size on the x-axis." % header[0])

    n_cols = len(header)
    data = np.full((len(body), n_cols), np.nan)
    for i, row in enumerate(body):
        for j in range(min(n_cols, len(row))):
            data[i, j] = _to_float(row[j], decimal_comma)
    keep = np.isfinite(data[:, 0])
    data = data[keep]
    if data.shape[0] < 10:
        raise ValueError("The file has no numeric data rows.")

    traces = []
    for j in range(1, n_cols):
        if header[j] == "":
            continue
        y = data[:, j]
        if not np.isfinite(y).any():
            continue
        y = np.where(np.isfinite(y), y, 0.0)
        well, sample = split_trace_name(header[j])
        traces.append({"column": header[j], "well": well, "sample": sample, "y": y})
    if not traces:
        raise ValueError("The file has no signal columns.")
    return {"file": file_name, "axis": axis, "axis_label": header[0], "x": data[:, 0], "traces": traces}


def is_peak_table(text):
    """True if the text is a ProSize peak table, not an electropherogram."""
    return "Peak ID" in text[:5000]


def parse_prosize_peak_table(text, file_name=""):
    """Read a ProSize "Peak Table" export: the peaks that ProSize found in each well.

    ProSize writes it either as one block per well (a line with the well and
    the sample name, then a header line that starts with "Peak ID") or as one
    table with the well in the first column.

    Returns {"file": name, "wells": {well: {"sample": name, "peaks": [...]}}}.
    Each peak has size_nt, percent (relative concentration, None for markers),
    from_nt and to_nt (None in exports without peak limits), rfu and marker
    ("LM", "UM" or "").
    """
    if text.startswith("\ufeff"):
        text = text[1:]
    counts = {d: text[:5000].count(d) for d in (",", ";", "\t")}
    delimiter = max(counts, key=counts.get)
    decimal_comma = delimiter == ";"
    rows = [[c.strip() for c in row] for row in csv.reader(io.StringIO(text), delimiter=delimiter)]
    is_well = re.compile(r"^[A-Ha-h]\d{1,2}$")
    wells = {}
    current = None
    columns = {}
    for i, cells in enumerate(rows):
        if not cells or not cells[0]:
            continue
        lowered = [c.lower() for c in cells]
        if "peak id" in lowered:
            # header line: where the columns are
            columns = {"id": lowered.index("peak id")}
            for j, low in enumerate(lowered):
                if low == "well":
                    columns["well"] = j
                elif low.startswith("sample"):
                    columns["sample"] = j
                elif low.startswith("size"):
                    columns["size"] = j
                elif low.startswith("percent") or low.startswith("% (conc"):
                    columns["percent"] = j
                elif low.startswith("from"):
                    columns["from"] = j
                elif low.startswith("to (") or low == "to":
                    columns["to"] = j
                elif low == "rfu":
                    columns["rfu"] = j
            continue
        following = rows[i + 1] if i + 1 < len(rows) else []
        if is_well.match(cells[0]) and following and following[0].lower() == "peak id":
            # block layout: the well and the sample name stand on their own line
            current = wells.setdefault(cells[0].upper(), {"sample": cells[1] if len(cells) > 1 else "", "peaks": []})
            continue
        if "size" not in columns:
            continue
        if "well" in columns:
            if not is_well.match(cells[columns["well"]]):
                continue
            sample = cells[columns["sample"]] if columns.get("sample", 99) < len(cells) else ""
            current = wells.setdefault(cells[columns["well"]].upper(), {"sample": sample, "peaks": []})
        if current is None or columns["id"] >= len(cells) or not cells[columns["id"]].isdigit():
            continue

        def cell(key):
            j = columns.get(key)
            if j is None or j >= len(cells):
                return None
            value = _to_float(re.sub(r"\(.*?\)", "", cells[j]), decimal_comma)
            return value if math.isfinite(value) else None

        size_text = cells[columns["size"]].upper() if columns["size"] < len(cells) else ""
        size = cell("size")
        if size is None:
            continue
        percent = cell("percent")
        marker = "LM" if "(LM)" in size_text else "UM" if "(UM)" in size_text else ""
        if not marker and percent is None and size <= LM_SEARCH_NT:
            marker = "LM"          # the one-table layout does not tag the lower marker
        current["peaks"].append({"size_nt": size, "percent": None if marker else percent,
                                 "from_nt": cell("from"), "to_nt": cell("to"), "rfu": cell("rfu"), "marker": marker})
    if not wells:
        raise ValueError("No wells found. Export the peak table from ProSize as a CSV file.")
    return {"file": file_name, "wells": wells}


# ----------------------------------------------------------------------------
# Small numerical helpers
# ----------------------------------------------------------------------------

def moving_average(y, width):
    """Centred moving average; the ends are averaged over the points that exist."""
    width = int(width)
    if width <= 1 or len(y) < 2:
        return np.asarray(y, dtype=float).copy()
    kernel = np.ones(width)
    total = np.convolve(y, kernel, mode="same")
    count = np.convolve(np.ones(len(y)), kernel, mode="same")
    return total / count


def noise_level(y):
    """Standard deviation of the point-to-point noise, from second differences."""
    if len(y) < 5:
        return 0.0
    d = np.diff(y, 2)
    return float(1.4826 * np.median(np.abs(d - np.median(d))) / math.sqrt(6.0))


def gaussian(u, height, centre, sigma):
    return height * np.exp(-0.5 * ((u - centre) / sigma) ** 2)


def two_sided_gaussian(u, height, centre, sigma_left, sigma_right):
    """A Gaussian whose two sides have their own widths. The height is the same."""
    d = u - centre
    return height * np.exp(-0.5 * (d / np.where(d < 0, sigma_left, sigma_right)) ** 2)


def peak_tail(u, height, centre, sigma_right):
    """The tail of a peak towards later migration (zero before the centre and at the centre)."""
    t = (u - centre) / sigma_right
    extra = TAIL_HEIGHT * (np.exp(-0.5 * (t / TAIL_WIDTH) ** 2) - np.exp(-0.5 * t * t))
    return height * np.where(t > 0, extra, 0.0)


def peak_shape(u, component, tail=True):
    """Signal of one RNA species: two-sided Gaussian, with the tail if asked for.

    component is (height, centre, sigma, sigma_left, sigma_right) as returned
    by fit_height_kept.
    """
    height, centre, _, sigma_left, sigma_right = component
    curve = two_sided_gaussian(u, height, centre, sigma_left, sigma_right)
    return curve + peak_tail(u, height, centre, sigma_right) if tail else curve


def lower_hull(s, start, stop):
    """Data points at which a band stretched under s[start..stop] touches it."""
    hull = []
    for i in range(start, stop + 1):
        while len(hull) >= 2:
            a, b = hull[-2], hull[-1]
            if (s[b] - s[a]) * (i - a) >= (s[i] - s[a]) * (b - a):
                hull.pop()
            else:
                break
        hull.append(i)
    return hull


def touching_line(s, start, stop, i_peak):
    """The straight line that touches s from below on both sides of a peak.

    No point of s[start..stop] lies below the line, and the line stays the
    same if s is offset or tilted. Returns the two data points at which it
    touches, or None.
    """
    if not (start < i_peak < stop):
        return None
    hull = lower_hull(s, start, stop)
    for a, b in zip(hull[:-1], hull[1:]):
        if a < i_peak <= b or a <= i_peak < b:
            return a, b
    return None


def index_of_size(size, value):
    """Fractional data point number at which the trace reaches a size."""
    return float(np.interp(value, size, np.arange(len(size), dtype=float)))


def size_at_index(size, position):
    return float(np.interp(position, np.arange(len(size), dtype=float), size))


def marker_end(size, smooth):
    """Data point at which the lower marker has ended.

    The lower marker is the tallest point below LM_SEARCH_NT. Its end is the
    first point after it that is lower than the 15 points that follow, and at
    the latest the point at LM_TAIL_NT.
    """
    limit = int(np.searchsorted(size, LM_SEARCH_NT))
    n = len(size)
    if limit < 3:
        return 0
    i = int(np.argmax(smooth[:limit]))
    look = 15
    last = min(n, int(np.searchsorted(size, LM_TAIL_NT)))
    while i + 1 < last:
        ahead = smooth[i + 1:i + 1 + look]
        if len(ahead) == 0 or smooth[i] <= ahead.min():
            break
        i += 1
    return min(i, n - 1)


def apex(r, i):
    """Height and position of a peak top by a parabola through three points."""
    if i <= 0 or i >= len(r) - 1:
        return float(r[i]), float(i)
    y0, y1, y2 = r[i - 1], r[i], r[i + 1]
    curve = y0 - 2.0 * y1 + y2
    if curve >= 0:
        return float(y1), float(i)
    shift = 0.5 * (y0 - y2) / curve
    shift = max(-0.5, min(0.5, shift))
    return float(y1 - 0.25 * (y0 - y2) * shift), float(i + shift)


def flank_sigma(r, i_top, height, centre, level, side):
    """Width (sigma) of a Gaussian of given height and centre, from one flank.

    Uses the points of that flank, going out from the top, that are above
    level x height. Returns nan if the flank has fewer than two such points.
    """
    idx = []
    i = i_top + side
    threshold = level * height
    while 0 <= i < len(r) and r[i] >= threshold:
        idx.append(i)
        i += side
    # the first point below the threshold pins the width of narrow peaks
    if 0 <= i < len(r) and r[i] > 0:
        idx.append(i)
    if len(idx) < 2:
        return math.nan
    idx = np.array(idx)
    values = np.clip(r[idx], 1e-9, None)
    d = idx - centre
    log_ratio = np.log(height / values)
    weight = values ** 2
    denominator = float(np.sum(weight * d ** 4))
    if denominator <= 0:
        return math.nan
    q = float(np.sum(weight * d * d * log_ratio)) / denominator
    if q <= 0:
        return math.nan
    return math.sqrt(1.0 / (2.0 * q))


def fit_height_kept(r, i_detected, level, previous_sigma=None):
    """Two-sided Gaussian that keeps the measured height of a peak.

    r is the signal left after subtracting the baseline and the other peaks.
    Each side takes its width from its own flank. A flank that is much wider
    than the other carries a shoulder, so it counts up to FLANK_RATIO x the
    other flank only.
    Returns (height, centre, sigma, sigma_left, sigma_right) or None; sigma is
    the mean of the two sides.
    """
    lo = max(1, i_detected - 2)
    hi = min(len(r) - 2, i_detected + 2)
    if hi < lo:
        return None
    i_top = lo + int(np.argmax(r[lo:hi + 1]))
    height, centre = apex(r, i_top)
    if height <= 0:
        return None
    left = flank_sigma(r, i_top, height, centre, level, -1)
    right = flank_sigma(r, i_top, height, centre, level, +1)
    both = [s for s in (left, right) if math.isfinite(s)]
    if len(both) == 2:
        left, right = min(left, FLANK_RATIO * right), min(right, FLANK_RATIO * left)
    elif len(both) == 1:
        left = right = both[0]
    else:
        left = right = previous_sigma if previous_sigma else 2.0
    left = max(0.6, min(left, 150.0))
    right = max(0.6, min(right, 150.0))
    return height, centre, 0.5 * (left + right), left, right


def deconvolve(z, detected, level, tail=True):
    """Fit one height-kept peak per detected peak top, each on what the others leave.

    z         baseline-corrected signal
    detected  data points of the peak tops; the first one is the main peak
    tail      peaks have the tail of a single RNA species
    Returns (components, curves). A component is (height, centre, sigma,
    sigma_left, sigma_right), or None if that peak could not be fitted.
    """
    n = len(z)
    u = np.arange(n, dtype=float)
    components = [None] * len(detected)
    curves = [np.zeros(n) for _ in detected]
    for _ in range(12):
        largest_change = 0.0
        for k, i_peak in enumerate(detected):
            others = np.zeros(n)
            for j in range(len(detected)):
                if j != k:
                    others += curves[j]
            previous = components[k]
            fitted = fit_height_kept(z - others, i_peak, level, previous[2] if previous else None)
            if fitted is None:
                components[k] = None
                curves[k] = np.zeros(n)
                continue
            if previous:
                largest_change = max(largest_change,
                                     abs(fitted[0] - previous[0]) / max(previous[0], 1e-9),
                                     abs(fitted[2] - previous[2]) / max(previous[2], 1e-9))
            else:
                largest_change = 1.0
            components[k] = fitted
            curves[k] = peak_shape(u, fitted, tail)
        if largest_change < 1e-4:
            break
    return components, curves


# ----------------------------------------------------------------------------
# Guessing the RNA type
# ----------------------------------------------------------------------------

CIRC_WORDS = re.compile(r"circ|(?<![a-z])(crna|orna)(?![a-z])", re.I)
SA_WORDS = re.compile(r"(?<![a-z])(sa|sam|replicon|veev)(?![a-z])|sarna|sa[-_ ]rna", re.I)
MRNA_WORDS = re.compile(r"mrna", re.I)


def guess_rna_type(name, main_size, neighbour_ratio):
    """Guess mRNA, saRNA or circRNA.

    name             sample name (and file name) of the trace
    main_size        size of the main peak (nt)
    neighbour_ratio  height of the tallest separate peak between 0.5 x P and
                     2.5 x P, relative to the main peak (0 if none)
    Returns (type, reason, confident).

    The name decides first, then the size. A second peak next to the main peak
    is typical of circRNA, but in the Sheffield archive four out of five traces
    with such a peak are mRNA, so it only lowers the confidence of the guess.
    """
    if CIRC_WORDS.search(name):
        return "circRNA", 'the name contains "circ"', True
    if SA_WORDS.search(name):
        return "saRNA", 'the name contains "sa"', True
    if MRNA_WORDS.search(name):
        return "mRNA", 'the name contains "mRNA"', True
    if main_size >= 8000:
        return "saRNA", "the main peak is at %.0f nt" % main_size, True
    if main_size >= 7000:
        return "saRNA", "the main peak is at %.0f nt; a long mRNA is also possible" % main_size, False
    if neighbour_ratio >= 0.25 and main_size <= 6000:
        return "mRNA", ("there is a second peak next to the main peak (%.0f %% as tall); "
                        "this could be circRNA" % (100 * neighbour_ratio)), False
    return "mRNA", "one main peak at %.0f nt" % main_size, True


# ----------------------------------------------------------------------------
# Analysis of one trace
# ----------------------------------------------------------------------------

def _settings(settings):
    merged = dict(DEFAULT_SETTINGS)
    if settings:
        for key, value in settings.items():
            if key in merged and value is not None:
                merged[key] = value
    return merged


def _empty_result(status, message):
    return {"status": status, "message": message, "flags": [], "peaks": [], "integrity_percent": None}


def find_peaks(y, prominence, min_width):
    """Local maxima that stand out from their surroundings.

    A peak is kept if its prominence (its height above the higher of the two
    lowest points that separate it from taller signal on either side) is at
    least `prominence`, and if it is at least `min_width` data points wide at
    half its prominence. Returns (data points, prominences).
    """
    y = np.asarray(y, dtype=float)
    n = len(y)
    if n < 3:
        return np.array([], dtype=int), np.array([])
    rising = y[1:-1] > y[:-2]
    not_falling_after = y[1:-1] >= y[2:]
    tops = np.where(rising & not_falling_after)[0] + 1
    kept = []
    prominences = []
    for i in tops:
        height = y[i]
        # flat tops: take the middle of the plateau, once
        j = i
        while j + 1 < n and y[j + 1] == height:
            j += 1
        if j + 1 < n and y[j + 1] > height:
            continue
        middle = (i + j) // 2
        higher_left = np.where(y[:i] > height)[0]
        start = higher_left[-1] if len(higher_left) else 0
        higher_right = np.where(y[j + 1:] > height)[0]
        stop = j + 1 + higher_right[0] if len(higher_right) else n - 1
        prom = height - max(y[start:i + 1].min(), y[j:stop + 1].min())
        if prom < prominence:
            continue
        # width at half prominence, with the crossings interpolated
        level = height - 0.5 * prom
        a = i
        while a > start and y[a] > level:
            a -= 1
        left = a + (level - y[a]) / (y[a + 1] - y[a]) if y[a] < level and y[a + 1] != y[a] else float(a)
        b = j
        while b < stop and y[b] > level:
            b += 1
        right = b - (level - y[b]) / (y[b - 1] - y[b]) if y[b] < level and y[b - 1] != y[b] else float(b)
        if right - left < min_width:
            continue
        kept.append(middle)
        prominences.append(prom)
    return np.array(kept, dtype=int), np.array(prominences)


def detect_peaks(height_above, start, stop, threshold):
    """Peaks of a smoothed signal between two data points (stop included)."""
    segment = height_above[start:stop + 1]
    if len(segment) < 5:
        return np.array([], dtype=int), np.array([])
    found, prominences = find_peaks(segment, threshold, 1.5)
    return found + start, prominences


def analyse_trace(size, y, settings=None, override=None, name=""):
    """Analyse one trace.

    size      sizes (nt) of the data points, increasing
    y         signal (RFU)
    settings  dict like DEFAULT_SETTINGS (missing items take the defaults)
    override  dict of choices for this trace only; any of:
                rna_type, main_size_nt, window_lower_nt, window_upper_nt,
                baseline_left_nt, baseline_right_nt
    name      sample name, used for guessing the RNA type
    Returns a dict that can be written as JSON.
    """
    cfg = _settings(settings)
    override = override or {}
    size = np.asarray(size, dtype=float)
    y = np.asarray(y, dtype=float)
    n = len(y)
    if n < 30:
        return _empty_result("no_peak", "The trace is too short.")
    u = np.arange(n, dtype=float)
    noise = noise_level(y)
    smooth3 = moving_average(y, 3)
    smooth5 = moving_average(y, 5)

    # lower marker
    i_marker = marker_end(size, smooth5)
    if cfg["min_size_nt"] and cfg["min_size_nt"] > 0:
        i_marker = max(i_marker, int(np.searchsorted(size, cfg["min_size_nt"])))
    if i_marker >= n - 20:
        return _empty_result("no_peak", "No signal after the lower marker.")

    # main peak
    floor = float(np.percentile(y[i_marker:], 10))
    above = smooth3 - floor
    tallest = float(above[i_marker:].max())
    minimum_height = max(float(cfg["min_peak_rfu"]), 8.0 * noise)
    prominence = max(cfg["peak_prominence"] / 100.0 * tallest, 5.0 * noise, 1e-9)
    candidates, prominences = detect_peaks(above, i_marker, n - 1, prominence)
    if tallest < minimum_height or len(candidates) == 0:
        result = _empty_result("no_peak", "No peak found (highest signal %.0f RFU)." % max(tallest, 0.0))
        result["marker_end_nt"] = float(size[i_marker])
        return result
    if override.get("main_size_nt"):
        wanted = index_of_size(size, float(override["main_size_nt"]))
        i_main = int(candidates[np.argmin(np.abs(candidates - wanted))])
        if abs(i_main - wanted) > 15:
            lo = max(i_marker, int(wanted) - 8)
            hi = min(n - 1, int(wanted) + 8)
            i_main = lo + int(np.argmax(smooth3[lo:hi + 1]))
    else:
        i_main = int(candidates[np.argmax(above[candidates])])
    main_height_raw, main_centre_raw = apex(smooth3 - floor, i_main)
    main_size = size_at_index(size, main_centre_raw)

    # RNA type
    # a neighbour counts if it is a peak of its own, not a bump on a smear
    near = [above[c] for c, prom in zip(candidates, prominences)
            if c != i_main and 0.5 * main_size <= size[c] <= 2.5 * main_size and prom >= 0.6 * above[c]]
    neighbour_ratio = max(near, default=0.0) / max(above[i_main], 1e-9)
    guess, reason, confident = guess_rna_type(name, main_size, neighbour_ratio)
    rna_type = override.get("rna_type") or cfg["rna_type"]
    if rna_type not in RNA_TYPES:
        rna_type = guess
    preset = TYPE_PRESETS[rna_type]
    lower_factor = cfg["window_lower"] if cfg["window_lower"] is not None else preset["window_lower"]
    upper_factor = cfg["window_upper"] if cfg["window_upper"] is not None else preset["window_upper"]

    # analysis window
    flags = []
    lower_nt = float(override.get("window_lower_nt") or lower_factor * main_size)
    upper_nt = float(override.get("window_upper_nt") or upper_factor * main_size)
    i_lo = int(math.ceil(index_of_size(size, lower_nt)))
    i_hi = int(math.floor(index_of_size(size, upper_nt)))
    # the signal dips just after the lower marker: the window and the baseline stay clear of it
    i_tail = max(i_marker, int(np.searchsorted(size, min(LM_TAIL_NT, 0.5 * main_size))))
    i_lo = max(i_lo, i_tail)
    if upper_nt > size[-1]:
        flags.append("the window is cut by the end of the trace")
    i_hi = min(i_hi, n - 1)
    i_lo = min(i_lo, i_main - 3)
    i_hi = max(i_hi, i_main + 3)
    i_lo = max(i_lo, 0)
    i_hi = min(i_hi, n - 1)

    # Baseline: the straight line that lies under the smoothed trace and
    # touches it at two points. Of the lines that do so, it is the one that
    # leaves the smallest area in the window (the side of a band stretched
    # under the trace that passes under the middle of the window).
    smooth_base = moving_average(y, BASELINE_SMOOTH)
    i_start = i_tail if i_main - i_tail >= BASELINE_MIN_POINTS else i_marker
    if i_main - i_start < BASELINE_MIN_POINTS:
        flags.append("the main peak is close to the lower marker: check the baseline")
    if n - 1 - i_hi >= BASELINE_MIN_POINTS:
        i_reach = int(math.floor(index_of_size(size, min(float(size[-1]), BASELINE_REACH * float(size[i_hi])))))
        i_reach = min(max(i_reach, i_hi + 2 * BASELINE_MIN_POINTS), n - 1)
    else:
        i_reach = n - 1
        flags.append("the trace ends just after the window: check the baseline")

    def line_under(i_under):
        """Baseline (level at point 0, slope) that touches the trace around a data point."""
        i_under = min(max(i_under, i_start + 1), i_reach - 1)
        touch = touching_line(smooth_base, i_start, i_reach, i_under)
        if touch is None:
            return float(smooth_base[i_main]), 0.0
        a, b = touch
        rise = (float(smooth_base[b]) - float(smooth_base[a])) / (b - a)
        return float(smooth_base[a]) - rise * a, rise

    level, slope = line_under(int(round(0.5 * (i_lo + i_hi))))
    baseline = level + slope * u
    # The second way to draw the line, for the quality check: touching the
    # trace on both sides of the main peak.
    other_level, other_slope = line_under(i_main)
    # The two points shown on the plot: where the trace leaves the line on each
    # side of the main peak.
    gap = smooth_base - baseline
    on_line = max(3.0 * noise, 0.002 * tallest)
    before = gap[i_start:i_main]
    close = np.where(before <= on_line)[0]
    i_left = i_start + int(close[-1] if len(close) else np.argmin(before))
    after = gap[i_main + 1:i_reach + 1]
    close = np.where(after <= on_line)[0]
    i_right = i_main + 1 + int(close[0] if len(close) else np.argmin(after))
    b_left, b_right = float(baseline[i_left]), float(baseline[i_right])
    baseline_set = bool(override.get("baseline_left_nt") or override.get("baseline_right_nt"))
    if baseline_set:
        # the user moved a point: the baseline is the straight line between
        # the two points and is level outside them
        if override.get("baseline_left_nt"):
            i_left = int(round(index_of_size(size, float(override["baseline_left_nt"]))))
        if override.get("baseline_right_nt"):
            i_right = int(round(index_of_size(size, float(override["baseline_right_nt"]))))
        i_left = max(0, min(i_left, n - 2))
        i_right = max(i_left + 1, min(i_right, n - 1))
        b_left, b_right = float(smooth_base[i_left]), float(smooth_base[i_right])
        slope = (b_right - b_left) / (i_right - i_left)
        baseline = b_left + slope * (np.clip(u, i_left, i_right) - i_left)
        z = y - baseline
    else:
        # The line touches the lowest points of the noise and of the slow ripple
        # of the background: it is raised to their middle. Where ProSize has set
        # the signal to exactly zero no background is left, and nothing is raised.
        lift = math.hypot(BASELINE_NOISE_LIFT * noise, BACKGROUND_RIPPLE)
        z = y - baseline - np.where(np.abs(y) > CLIPPED_RFU, lift, 0.0)
        b_left += lift
        b_right += lift

    # peaks in the window
    z3 = moving_average(z, 3)
    main_height = float(z3[i_main])
    if main_height <= 0:
        return _empty_result("no_peak", "The main peak does not rise above the baseline.")
    threshold = max(cfg["peak_prominence"] / 100.0 * main_height, 5.0 * noise, 1e-9)
    found = [int(p) for p in detect_peaks(z3, i_lo, i_hi, threshold)[0]] if cfg["fit_neighbours"] else []
    found = [p for p in found if abs(p - i_main) > 2 and z3[p] > 0]
    found.sort(key=lambda p: -z3[p])
    detected = [i_main] + found[:max(0, int(cfg["max_peaks"]) - 1)]

    # deconvolution with the peak heights kept
    level = min(max(cfg["fit_level"] / 100.0, 0.2), 0.9)
    tail = bool(cfg["peak_tail"])
    components, curves = deconvolve(z, detected, level, tail)
    if components[0] is None:
        return _empty_result("no_peak", "The main peak could not be fitted.")
    # A hump much wider than the main peak is a smear of fragments, not a peak
    # of one RNA species. It is left out of the fit and stays in the total area.
    for _ in range(3):
        widest = MAX_WIDTH_RATIO * components[0][2]
        keep = [k for k, c in enumerate(components) if k == 0 or (c is not None and c[2] <= widest)]
        if len(keep) == len(detected):
            break
        detected = [detected[k] for k in keep]
        components, curves = deconvolve(z, detected, level, tail)
        if components[0] is None:
            return _empty_result("no_peak", "The main peak could not be fitted.")
    n_distinct = len(detected)
    if cfg["fit_neighbours"]:
        # Shoulders have no top of their own; they show up as peaks in what the
        # fitted peaks leave over. They are fitted on that remainder and do not
        # change the peaks fitted above, so the main peak stays as it is.
        shoulder_height = max(SHOULDER_FRACTION * components[0][0], 8.0 * noise)
        for _ in range(3):
            if len(detected) >= int(cfg["max_peaks"]):
                break
            left_over = z - sum(curves)
            smooth_left_over = moving_average(left_over, 3)
            extra, _ = detect_peaks(smooth_left_over, i_lo, i_hi, shoulder_height)
            extra = [int(p) for p in extra
                     if smooth_left_over[p] >= shoulder_height and min(abs(p - q) for q in detected) > 2]
            if not extra:
                break
            extra.sort(key=lambda p: -smooth_left_over[p])
            for p in extra[:int(cfg["max_peaks"]) - len(detected)]:
                fitted = fit_height_kept(z - sum(curves), p, level)
                if fitted is None or fitted[0] < shoulder_height or fitted[2] > MAX_WIDTH_RATIO * components[0][2]:
                    continue
                detected.append(p)
                components.append(fitted)
                curves.append(peak_shape(u, fitted, tail))

    # A tail counts only as far as the signal is there: each peak gets its
    # Gaussian, plus its tail where signal is left over, the main peak first.
    cores = [np.zeros(n) if c is None else two_sided_gaussian(u, c[0], c[1], c[3], c[4]) for c in components]
    if tail:
        left_over = z - sum(cores)
        for k, component in enumerate(components):
            if component is None:
                continue
            credit = np.clip(left_over, 0.0, peak_tail(u, component[0], component[1], component[4]))
            left_over = left_over - credit
            curves[k] = cores[k] + credit
    else:
        curves = cores

    # areas
    window = slice(i_lo, i_hi + 1)
    if cfg["area_axis"] == "size":
        step = np.gradient(size)          # nt per data point
    else:
        step = np.ones(n)                 # one data point = one time step
    total_area = float(np.trapezoid(z[window] * step[window]))
    model = np.zeros(n)
    peaks = []
    for k, component in enumerate(components):
        if component is None:
            continue
        height, centre, sigma, sigma_left, sigma_right = component
        model += curves[k]
        area = float(np.trapezoid(curves[k][window] * step[window]))
        left_nt = size_at_index(size, centre - 1.1774 * sigma_left)
        right_nt = size_at_index(size, centre + 1.1774 * sigma_right)
        drawn = np.where(curves[k] > 0.0005 * height)[0]
        first, last = (int(drawn[0]), int(drawn[-1])) if len(drawn) else (int(round(centre)), int(round(centre)))
        peaks.append({
            "main": k == 0,
            "shoulder": k >= n_distinct,
            "size_nt": size_at_index(size, centre),
            "centre_point": centre,
            "sigma_points": sigma,
            "sigma_left_points": sigma_left,
            "sigma_right_points": sigma_right,
            "height_rfu": height,
            "measured_height_rfu": float(z[int(round(centre))]),
            "fwhm_nt": right_nt - left_nt,
            "area": area,
            "tail_percent_of_peak": 100.0 * float(np.sum((curves[k] - cores[k])[window] * step[window])) / area if area > 0 else None,
            "percent_of_total": 100.0 * area / total_area if total_area > 0 else None,
            "curve_start": first,
            "curve": [round(float(v), 1) for v in curves[k][first:last + 1]],
        })
    peaks.sort(key=lambda p: p["size_nt"])
    main = [p for p in peaks if p["main"]][0]

    # how well the fitted peaks describe the top of the main peak
    centre, sigma = main["centre_point"], main["sigma_points"]
    a = max(i_lo, int(math.floor(centre - 2.0 * sigma)))
    b = min(i_hi, int(math.ceil(centre + 2.0 * sigma)))
    part = z[a:b + 1]
    spread = float(np.sum((part - part.mean()) ** 2))
    fit_r2 = 1.0 - float(np.sum((part - model[a:b + 1]) ** 2)) / spread if spread > 0 else None

    integrity = 100.0 * main["area"] / total_area if total_area > 0 else None
    assigned = sum(p["area"] for p in peaks)
    # By how many points the integrity moves if the background of this well
    # differs from the usual one by BACKGROUND_SPREAD.
    carrying = float(np.sum(step[window][np.abs(y[window]) > CLIPPED_RFU]))
    background_points = integrity * BACKGROUND_SPREAD * carrying / total_area if total_area > 0 else None

    # quality checks, the same for every trace
    a3 = max(0, int(math.floor(centre - 3.0 * sigma)))
    b3 = min(n - 1, int(math.ceil(centre + 3.0 * sigma)))
    total_points = float(np.trapezoid(z[window]))
    if baseline_set or total_points <= 0:
        baseline_doubt = None
    else:
        other = other_level + other_slope * u
        baseline_doubt = 100.0 * abs(float(np.trapezoid((other - baseline)[window]))) / total_points
    whole_main = float(np.sum(curves[0] * step))
    main_inside = 100.0 * main["area"] / whole_main if whole_main > 0 else None
    if integrity is None:
        flags.append("the total area is not positive")
    elif integrity > CHECK_INTEGRITY_ABOVE:
        flags.append("integrity above 100 %: the fitted main peak is larger than the measured signal")
    if float(y[a3:b3 + 1].max()) >= OVERLOAD_RFU:
        flags.append("the main peak overloads the detector (%s RFU or more): dilute the sample and run it again"
                     % format(int(OVERLOAD_RFU), ","))
    if background_points is None or background_points > 20.0:
        flags.append("low signal (main peak %.0f RFU): too weak beside the background of the instrument for a reliable value"
                     % main["height_rfu"])
    elif background_points > CHECK_BACKGROUND:
        flags.append("low signal (main peak %.0f RFU): the background of the instrument can move this value by about %.0f points"
                     % (main["height_rfu"], background_points))
    if fit_r2 is not None and fit_r2 < cfg["flag_fit_r2"]:
        flags.append("the fitted peak does not follow the main peak closely (R2 %.2f)" % fit_r2)
    if main_inside is not None and main_inside < CHECK_MAIN_SHARE:
        flags.append("the main peak is wider than the analysis window: this looks like a smear, not a peak")
    if baseline_doubt is not None and baseline_doubt > CHECK_BASELINE_DOUBT:
        flags.append("the baseline is not straight: drawn the other way (touching the trace on both sides of "
                     "the main peak) the total area changes by %.0f %%" % baseline_doubt)

    return {
        "status": "flagged" if flags else "ok",
        "message": "",
        "flags": flags,
        "rna_type": rna_type,
        "type_guess": guess,
        "type_reason": reason,
        "type_confident": bool(confident),
        "main_size_nt": main["size_nt"],
        "main_height_rfu": main["height_rfu"],
        "main_fwhm_nt": main["fwhm_nt"],
        "integrity_percent": integrity,
        "other_peaks_percent": 100.0 * (assigned - main["area"]) / total_area if total_area > 0 else None,
        "unassigned_percent": 100.0 * (total_area - assigned) / total_area if total_area > 0 else None,
        "fit_r2": fit_r2,
        "baseline_doubt_percent": baseline_doubt,
        "background_points": background_points,
        "baseline_set_by_user": baseline_set,
        "main_peak_inside_window_percent": main_inside,
        "total_area": total_area,
        "noise_rfu": noise,
        "marker_end_nt": float(size[i_marker]),
        "window_nt": [float(size[i_lo]), float(size[i_hi])],
        "window_points": [i_lo, i_hi],
        "baseline_points": [i_left, i_right],
        "baseline_nt": [float(size[i_left]), float(size[i_right])],
        "baseline_rfu": [b_left, b_right],
        "peaks": peaks,
    }


# ----------------------------------------------------------------------------
# Whole files
# ----------------------------------------------------------------------------

def is_skipped(name, settings=None):
    cfg = _settings(settings)
    lowered = name.lower()
    return any(word and word.lower() in lowered for word in cfg["skip_names"])


def analyse_parsed(parsed, settings=None, overrides=None):
    """Analyse every trace of a parsed file. overrides maps column name -> dict."""
    overrides = overrides or {}
    results = []
    for trace in parsed["traces"]:
        override = overrides.get(trace["column"], {})
        if parsed["axis"] == "time":
            result = _empty_result("skipped", "This file has time on the x-axis. Export it from ProSize with the size (nt) on the x-axis.")
        elif is_skipped(trace["column"], settings) and not override.get("include"):
            result = _empty_result("skipped", "Skipped (ladder).")
        else:
            result = analyse_trace(parsed["x"], trace["y"], settings, override,
                                   name=trace["sample"] + " " + parsed.get("file", ""))
        result["column"] = trace["column"]
        result["well"] = trace["well"]
        result["sample"] = trace["sample"]
        results.append(result)
    return results


def _clean(value):
    """Make a result JSON-safe (no NaN, no NumPy types)."""
    if isinstance(value, dict):
        return {k: _clean(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_clean(v) for v in value]
    if isinstance(value, (np.floating, float)):
        value = float(value)
        return value if math.isfinite(value) else None
    if isinstance(value, np.integer):
        return int(value)
    if isinstance(value, np.bool_):
        return bool(value)
    return value


# Functions called from the web page. Text in, JSON text out.

_FILES = {}


def web_load(file_id, file_name, text):
    """Read a file and keep it in memory. Returns the traces for plotting."""
    parsed = parse_prosize_csv(text, file_name)
    _FILES[file_id] = parsed
    return json.dumps(_clean({
        "file": file_name,
        "axis": parsed["axis"],
        "axis_label": parsed["axis_label"],
        "x": [round(float(v), 2) for v in parsed["x"]],
        "traces": [{"column": t["column"], "well": t["well"], "sample": t["sample"],
                    "y": [round(float(v), 2) for v in t["y"]]} for t in parsed["traces"]],
    }))


def web_analyse(file_id, settings_json="{}", overrides_json="{}", only_column=None):
    """Analyse a loaded file (or one of its traces). Returns the results as JSON."""
    parsed = _FILES[file_id]
    settings = json.loads(settings_json)
    overrides = json.loads(overrides_json)
    if only_column is not None:
        parsed = dict(parsed)
        parsed["traces"] = [t for t in parsed["traces"] if t["column"] == only_column]
    return json.dumps(_clean(analyse_parsed(parsed, settings, overrides)))


def web_peak_table(file_name, text):
    """Read a ProSize peak table. Returns its wells and peaks as JSON."""
    return json.dumps(_clean(parse_prosize_peak_table(text, file_name)))


def web_forget(file_id):
    _FILES.pop(file_id, None)
    return "{}"


def web_info():
    return json.dumps({"version": VERSION, "defaults": DEFAULT_SETTINGS, "presets": TYPE_PRESETS,
                       "types": list(RNA_TYPES), "smooth": BASELINE_SMOOTH})


# ----------------------------------------------------------------------------
# Example data (artificial traces, for trying the tool without a file)
# ----------------------------------------------------------------------------

def demo_axis(n_points=1150):
    """A size axis like that of a ProSize RNA export: straight lines between ladder sizes."""
    node_points = [0, 20, 250, 390, 490, 550, 600, 670, 715, 780]
    node_sizes = [1, 15, 200, 500, 1000, 1500, 2000, 3000, 4000, 6000]
    points = np.arange(n_points, dtype=float)
    size = np.interp(points, node_points, node_sizes)
    beyond = points > node_points[-1]
    slope = (node_sizes[-1] - node_sizes[-2]) / (node_points[-1] - node_points[-2])
    size[beyond] = node_sizes[-1] + slope * (points[beyond] - node_points[-1])
    return size


DEMO_RIPPLE_POINTS = 25
DEMO_NOISE = 1.5            # RFU: with this size the ripple of the example data is like that of blank wells


def demo_trace(size, peaks, smear=None, seed=0, background=4.0, noise=DEMO_NOISE, tail=True):
    """An artificial trace.

    peaks  list of (size_nt, height_rfu, sigma_points)
    noise  size (standard deviation, RFU) of the slow ripple of the background
    smear  (from_nt, to_nt, height_rfu) of a fragment smear that rises towards to_nt, or None
    tail   peaks have the tail of a single RNA species (False: Gaussian peaks)
    """
    n = len(size)
    u = np.arange(n, dtype=float)
    rng = np.random.default_rng(seed)
    # The background of a ProSize export ripples slowly (ProSize smooths the
    # fast noise away): white noise, averaged over DEMO_RIPPLE_POINTS points.
    slow = moving_average(rng.normal(0.0, 1.0, n + 2 * DEMO_RIPPLE_POINTS), DEMO_RIPPLE_POINTS)[DEMO_RIPPLE_POINTS:-DEMO_RIPPLE_POINTS]
    y = background + noise * slow * math.sqrt(DEMO_RIPPLE_POINTS)
    y += gaussian(u, 2500.0, index_of_size(size, 15.0), 3.0)            # lower marker
    for peak_size, height, sigma in peaks:
        centre = index_of_size(size, peak_size)
        y += gaussian(u, height, centre, sigma)
        if tail:
            y += peak_tail(u, height, centre, sigma)
    if smear:
        start, stop, height = (index_of_size(size, smear[0]), index_of_size(size, smear[1]), smear[2])
        ramp = np.clip((u - start) / max(stop - start, 1.0), 0.0, 1.0) ** 2
        y += height * ramp * (u <= stop)
    return y


def demo_csv():
    """Text of an artificial ProSize export with mRNA, saRNA and circRNA traces."""
    size = demo_axis()
    columns = [
        ("A1: mRNA eGFP intact", demo_trace(size, [(1040, 6000, 5.0)], None, 1)),
        ("A2: mRNA eGFP some fragments", demo_trace(size, [(1040, 5000, 5.0)], (300, 1000, 260), 2)),
        ("A3: mRNA eGFP degraded", demo_trace(size, [(1040, 2500, 5.0)], (150, 1000, 700), 3)),
        ("A4: Sample 4", demo_trace(size, [(4300, 7000, 5.5)], (900, 4150, 500), 4)),
        ("A5: sa eGFP intact", demo_trace(size, [(9500, 8000, 7.0)], (2500, 9100, 350), 5)),
        ("A6: sa eGFP degraded", demo_trace(size, [(9500, 3000, 7.0)], (800, 8600, 1100), 6)),
        ("A7: Sample 7", demo_trace(size, [(11000, 5000, 7.5)], (3000, 10500, 400), 7)),
        ("A8: circ nLuc crude", demo_trace(size, [(1520, 6000, 4.5), (1750, 2600, 4.5), (3300, 1300, 6.0)], (400, 1450, 120), 8)),
        ("A9: circ nLuc purified", demo_trace(size, [(1520, 9000, 4.5), (1750, 900, 4.5)], None, 9)),
        ("A10: Sample 10", demo_trace(size, [(1900, 5000, 4.5), (2300, 2400, 5.0)], None, 10)),
        ("A11: Blank", demo_trace(size, [], None, 11)),
        ("A12: Ladder", demo_trace(size, [(s, 4000, 5.0) for s in (200, 500, 1000, 1500, 2000, 3000, 4000, 6000)], None, 12)),
    ]
    lines = ["Size (nt)," + ",".join(name for name, _ in columns)]
    for i in range(len(size)):
        lines.append("%.2f," % size[i] + ",".join("%.2f" % y[i] for _, y in columns))
    return "\n".join(lines) + "\n"


def web_demo():
    return demo_csv()


# ----------------------------------------------------------------------------
# Command line: python cge_core.py file.csv [file.csv ...]
# ----------------------------------------------------------------------------

def main(arguments):
    if not arguments:
        print("Usage: python cge_core.py Electropherogram.csv [more.csv ...]")
        return 1
    print("file,well,sample,rna_type,main_size_nt,integrity_percent,status,flags")
    for path in arguments:
        with open(path, encoding="utf-8-sig") as handle:
            parsed = parse_prosize_csv(handle.read(), path.replace("\\", "/").split("/")[-1])
        for r in analyse_parsed(parsed):
            if r["status"] in ("ok", "flagged"):
                print('"%s",%s,"%s",%s,%.0f,%.1f,%s,"%s"' % (
                    parsed["file"], r["well"], r["sample"], r["rna_type"], r["main_size_nt"],
                    r["integrity_percent"] if r["integrity_percent"] is not None else float("nan"),
                    r["status"], "; ".join(r["flags"])))
            else:
                print('"%s",%s,"%s",,,,%s,"%s"' % (parsed["file"], r["well"], r["sample"], r["status"], r["message"]))
    return 0


if __name__ == "__main__":
    import sys
    sys.exit(main(sys.argv[1:]))
