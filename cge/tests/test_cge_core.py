"""Checks of cge_core.py on artificial traces. Run with:  python tests/test_cge_core.py"""

import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import cge_core as cc


def known_integrity(size, peak_size, height, sigma, smear, tail=True, axis="size"):
    """Share of the area in the window that belongs to a peak of known height and width."""
    u = np.arange(len(size), dtype=float)
    marker = cc.gaussian(u, 2500.0, cc.index_of_size(size, 15.0), 3.0)
    peak = cc.demo_trace(size, [(peak_size, height, sigma)], None, background=0.0, noise=0.0, tail=tail) - marker
    everything = cc.demo_trace(size, [(peak_size, height, sigma)], smear, background=0.0, noise=0.0, tail=tail) - marker
    lo = int(np.searchsorted(size, 100.0))
    hi = int(math.floor(cc.index_of_size(size, 1.175 * peak_size)))
    step = np.gradient(size) if axis == "size" else np.ones(len(size))      # nt per data point
    return 100.0 * float(np.trapezoid((peak * step)[lo:hi + 1])) / float(np.trapezoid((everything * step)[lo:hi + 1]))


def check(condition, message):
    if not condition:
        raise AssertionError(message)
    print("ok   " + message)


def main():
    size = cc.demo_axis()

    # a single clean peak is close to 100 %, with the tail of a real peak and without it
    for tail in (True, False):
        for peak_size in (150, 400, 1040, 4300, 9500, 14000):
            y = cc.demo_trace(size, [(peak_size, 5000, 5.0)], None, seed=1, tail=tail)
            r = cc.analyse_trace(size, y)
            check(r["status"] == "ok" and abs(r["integrity_percent"] - 100) < 2,
                  "clean %s at %d nt reads %.1f %% (expected 100)"
                  % ("peak with a tail" if tail else "Gaussian peak", peak_size, r["integrity_percent"]))
            check(abs(r["main_size_nt"] - peak_size) < 0.02 * peak_size,
                  "its size is found (%.0f nt)" % r["main_size_nt"])

    # a peak next to a fragment smear reads the known share (the smear ends before the peak,
    # so that the true share is known exactly)
    for peak_size, smear in ((1040, (300, 850, 260)), (4300, (900, 3700, 500)), (9500, (800, 8300, 1100))):
        y = cc.demo_trace(size, [(peak_size, 4000, 6.0)], smear, seed=2)
        for axis in ("size", "time"):
            expected = known_integrity(size, peak_size, 4000, 6.0, smear, axis=axis)
            r = cc.analyse_trace(size, y, {"area_axis": axis})
            check(abs(r["integrity_percent"] - expected) < 3,
                  "peak at %d nt with a smear, areas over %s, reads %.1f %% (expected %.1f)" % (peak_size, axis, r["integrity_percent"], expected))

    # the measured height is kept
    y = cc.demo_trace(size, [(1040, 5000, 5.0)], (300, 1000, 260), seed=3)
    r = cc.analyse_trace(size, y)
    check(abs(r["main_height_rfu"] - 5000) < 0.03 * 5000, "the fitted height equals the measured height (%.0f RFU)" % r["main_height_rfu"])

    # the result does not change if the trace is offset and tilted; a stronger signal changes it
    # only a little (the background of the instrument is the same, so it counts less)
    y = cc.demo_trace(size, [(1040, 4000, 6.0)], (300, 850, 260), seed=2)
    before = cc.analyse_trace(size, y)["integrity_percent"]
    tilted = cc.analyse_trace(size, y + 150.0 + 0.4 * np.arange(len(y)))["integrity_percent"]
    scaled = cc.analyse_trace(size, 3.0 * y)["integrity_percent"]
    check(abs(tilted - before) < 0.05, "an offset and a tilt of the trace change the result by %.3f points" % abs(tilted - before))
    check(abs(scaled - before) < 1.0, "a three times stronger signal changes the result by %.2f points" % abs(scaled - before))

    # the background of the instrument does not lower the result of a weak sample: a clean peak
    # reads 100 % whether it is strong or weak (40 artificial wells each)
    for peak_size, sigma, kind in ((1040, 5.0, "mRNA"), (9500, 7.0, "saRNA")):
        for height in (600, 1200, 5000):
            runs = [cc.analyse_trace(size, cc.demo_trace(size, [(peak_size, height, sigma)], None, seed=s), {"rna_type": kind}) for s in range(40)]
            middle = float(np.median([r["integrity_percent"] for r in runs]))
            check(abs(middle - 100) < 2.5, "clean %s peak of %d RFU at %d nt reads %.1f %% (middle of 40 wells)" % (kind, height, peak_size, middle))
    weak = cc.analyse_trace(size, cc.demo_trace(size, [(1040, 300, 5.0)], None, seed=1))
    strong = cc.analyse_trace(size, cc.demo_trace(size, [(1040, 6000, 5.0)], None, seed=1))
    check(weak["background_points"] > 5 > 1 > strong["background_points"] and any("low signal" in f for f in weak["flags"]) and strong["status"] == "ok",
          "the background can move a 300 RFU peak by %.1f points (flagged) and a 6,000 RFU peak by %.1f" % (weak["background_points"], strong["background_points"]))
    # where ProSize has set the signal to exactly zero, no background is left and none is taken off
    y = cc.demo_trace(size, [(1040, 1200, 5.0)], None, seed=1, background=0.0, noise=0.0)
    check(abs(cc.analyse_trace(size, y)["integrity_percent"] - 100) < 1,
          "a peak on a signal of exactly zero reads %.1f %%" % cc.analyse_trace(size, y)["integrity_percent"])

    # the result is stable against noise
    values = [cc.analyse_trace(size, cc.demo_trace(size, [(1040, 4000, 6.0)], (300, 850, 260), seed=s))["integrity_percent"]
              for s in range(20)]
    check(float(np.std(values)) < 0.5, "20 noisy copies of one trace agree (SD %.2f points)" % float(np.std(values)))

    # overlapping peaks are separated
    y = cc.demo_trace(size, [(1520, 6000, 4.5), (1750, 3000, 4.5)], None, seed=4)
    r = cc.analyse_trace(size, y, {"rna_type": "circRNA", "area_axis": "time"})      # equal widths in time: the areas are 2 to 1
    shares = sorted(p["percent_of_total"] for p in r["peaks"])
    check(len(r["peaks"]) == 2 and abs(shares[1] - 66.7) < 3 and abs(shares[0] - 33.3) < 3,
          "two overlapping peaks read %.1f %% and %.1f %% (expected 66.7 and 33.3)" % (shares[1], shares[0]))

    # quality checks
    y = cc.demo_trace(size, [(1040, 62000, 5.0)], None, seed=5)
    r = cc.analyse_trace(size, y)
    check(r["status"] == "flagged" and any("overloads" in f for f in r["flags"]), "an overloaded peak is flagged")
    y = cc.demo_trace(size, [(1040, 60, 5.0)], None, seed=5, noise=0.3)
    r = cc.analyse_trace(size, y)
    check(r["status"] == "flagged" and any("low signal" in f for f in r["flags"]), "a peak of 60 RFU is flagged as low signal")
    y = cc.demo_trace(size, [(1040, 4000, 6.0)], None, seed=6)
    step_point = int(cc.index_of_size(size, 1040))
    y[:step_point] -= 1500.0
    r = cc.analyse_trace(size, y)
    check(r["status"] == "flagged" and any("baseline is not straight" in f for f in r["flags"]),
          "a step in the baseline under the main peak is flagged")
    y = cc.demo_trace(size, [(1040, 4000, 6.0)], None, seed=7)
    y += 3000.0 * np.exp(-np.arange(len(y)) / 150.0)        # the signal falls all the way from the marker
    r = cc.analyse_trace(size, y)
    check(r["marker_end_nt"] <= 101, "the lower marker ends at %.0f nt at the latest" % r["marker_end_nt"])

    # blank, ladder
    y = cc.demo_trace(size, [], None, seed=5)
    check(cc.analyse_trace(size, y)["status"] == "no_peak", "a blank has no peak")
    parsed = cc.parse_prosize_csv(cc.demo_csv(), "demo.csv")
    results = cc.analyse_parsed(parsed)
    check(results[-1]["status"] == "skipped", "the ladder is not analysed")
    check(all(r["status"] == "ok" for r in results[:10]), "the ten example samples pass the quality checks")
    check(abs(results[0]["integrity_percent"] - 100) < 1 and abs(results[8]["integrity_percent"] - 90.9) < 3,
          "example data: intact mRNA reads %.1f %%, purified circRNA %.1f %%" % (results[0]["integrity_percent"], results[8]["integrity_percent"]))

    # RNA type
    guesses = [r["type_guess"] for r in results[:10]]
    check(guesses == ["mRNA", "mRNA", "mRNA", "mRNA", "saRNA", "saRNA", "saRNA", "circRNA", "circRNA", "mRNA"],
          "RNA types are guessed from the name and the size: %s" % guesses)
    check(results[9]["type_confident"] is False, "a second peak lowers the confidence of an mRNA guess")

    # the user's choices
    y = cc.demo_trace(size, [(1520, 6000, 4.5), (1750, 3000, 4.5)], None, seed=4)
    r = cc.analyse_trace(size, y, {"rna_type": "circRNA"}, {"main_size_nt": 1750})
    check(abs(r["main_size_nt"] - 1750) < 30, "the user can pick another main peak (%.0f nt)" % r["main_size_nt"])
    y = cc.demo_trace(size, [(1040, 4000, 6.0)], (300, 850, 260), seed=2)
    auto = cc.analyse_trace(size, y)
    moved = cc.analyse_trace(size, y, None, {"baseline_left_nt": 400.0})
    check(moved["baseline_set_by_user"] and abs(moved["baseline_nt"][0] - 400) < 5 and moved["integrity_percent"] > auto["integrity_percent"],
          "the user can move a baseline point (integrity %.1f -> %.1f %%)" % (auto["integrity_percent"], moved["integrity_percent"]))

    # files
    text = cc.demo_csv().replace(",", ";").replace(".", ",")
    parsed2 = cc.parse_prosize_csv(text, "semicolon.csv")
    check(parsed2["axis"] == "size_nt" and len(parsed2["traces"]) == 12 and abs(parsed2["x"][5] - parsed["x"][5]) < 1e-6,
          "a file with semicolons and decimal commas is read")
    try:
        cc.parse_prosize_csv("a,b\n1,2\n", "bad.csv")
        check(False, "a file that is not an electropherogram is refused")
    except ValueError:
        check(True, "a file that is not an electropherogram is refused")

    # ProSize peak tables, in the two layouts that ProSize writes
    table = ("\ufeff,,,,,,,,\r\n\"B1\",\"eGFP 1\",,,,,,,\r\n"
             "Peak ID,Size (nt),Concentration (ng/uL),Percent relative concentration,nmole/L,From (nt),To (nt),RFU,Notes\r\n"
             "1,15 (LM),0.4875,,92.2,0,47,3111,\r\n2,194,0.4796,0.5,7.69,157,207,112,\r\n3,1048,77.2380,86.3,228.9,916,1501,28584,\r\n"
             " ,TIC: ,89.5,ng/uL,,,,,\r\n,,,,,,,,\r\nB2,Sample 2,,,,,\r\n"
             "Peak ID,Size (nt),% (Conc.) (ng/uL),nmole/L,ng/ul,RFU\r\n1,15 (LM),,92.2,0.5,3000\r\n2,1040,100.0,10.1,5.5,2500\r\n")
    check(cc.is_peak_table(table) and not cc.is_peak_table(cc.demo_csv()), "a peak table is told apart from an electropherogram")
    wells = cc.parse_prosize_peak_table(table, "x Peak Table.csv")["wells"]
    b1, b2 = wells["B1"]["peaks"], wells["B2"]["peaks"]
    check(len(b1) == 3 and b1[0]["marker"] == "LM" and b1[0]["percent"] is None
          and b1[2] == {"size_nt": 1048.0, "percent": 86.3, "from_nt": 916.0, "to_nt": 1501.0, "rfu": 28584.0, "marker": ""},
          "a ProSize peak table with peak limits is read")
    check(len(b2) == 2 and b2[1]["size_nt"] == 1040.0 and b2[1]["percent"] == 100.0 and b2[1]["from_nt"] is None and b2[1]["rfu"] == 2500.0,
          "a ProSize peak table without peak limits is read")
    flat = ("Well,Sample ID,Peak ID,Size (nt),% (Conc.) (ng/uL),nmole/L,ng/ul,RFU,TIC (ng/ul)\r\n"
            "F1,Run1,1,15,,106.0,0.52,753,216.5\r\nF1,Run1,2,1040,88.7,574.4,192.1,12284,216.5\r\nF1,Run1,,,,,,,216.5\r\nF2,Run2,1,15,,106.0,0.52,952,203.6\r\n")
    wells = cc.parse_prosize_peak_table(flat)["wells"]
    check(sorted(wells) == ["F1", "F2"] and wells["F1"]["sample"] == "Run1" and wells["F1"]["peaks"][0]["marker"] == "LM"
          and wells["F1"]["peaks"][1]["percent"] == 88.7, "a ProSize peak table written as one table is read")
    print("All checks passed.")


if __name__ == "__main__":
    main()
