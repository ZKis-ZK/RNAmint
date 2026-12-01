"""Checks of cge_core.py on artificial traces. Run with:  python tests/test_cge_core.py"""

import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import cge_core as cc


def known_integrity(size, peak_size, height, sigma, smear, tail=True):
    """Share of the area in the window that belongs to a peak of known height and width."""
    u = np.arange(len(size), dtype=float)
    marker = cc.gaussian(u, 2500.0, cc.index_of_size(size, 15.0), 3.0)
    peak = cc.demo_trace(size, [(peak_size, height, sigma)], None, background=0.0, noise=0.0, tail=tail) - marker
    everything = cc.demo_trace(size, [(peak_size, height, sigma)], smear, background=0.0, noise=0.0, tail=tail) - marker
    lo = int(np.searchsorted(size, 100.0))
    hi = int(math.floor(cc.index_of_size(size, 1.175 * peak_size)))
    return 100.0 * float(np.trapezoid(peak[lo:hi + 1])) / float(np.trapezoid(everything[lo:hi + 1]))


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
        expected = known_integrity(size, peak_size, 4000, 6.0, smear)
        r = cc.analyse_trace(size, y)
        check(abs(r["integrity_percent"] - expected) < 3,
              "peak at %d nt with a smear reads %.1f %% (expected %.1f)" % (peak_size, r["integrity_percent"], expected))

    # the measured height is kept
    y = cc.demo_trace(size, [(1040, 5000, 5.0)], (300, 1000, 260), seed=3)
    r = cc.analyse_trace(size, y)
    check(abs(r["main_height_rfu"] - 5000) < 0.03 * 5000, "the fitted height equals the measured height (%.0f RFU)" % r["main_height_rfu"])

    # the result does not change if the trace is offset and tilted, or scaled
    y = cc.demo_trace(size, [(1040, 4000, 6.0)], (300, 850, 260), seed=2)
    before = cc.analyse_trace(size, y)["integrity_percent"]
    tilted = cc.analyse_trace(size, y + 150.0 + 0.4 * np.arange(len(y)))["integrity_percent"]
    scaled = cc.analyse_trace(size, 3.0 * y)["integrity_percent"]
    check(abs(tilted - before) < 0.05, "an offset and a tilt of the trace change the result by %.3f points" % abs(tilted - before))
    check(abs(scaled - before) < 0.05, "a three times stronger signal changes the result by %.3f points" % abs(scaled - before))

    # the result is stable against noise
    values = [cc.analyse_trace(size, cc.demo_trace(size, [(1040, 4000, 6.0)], (300, 850, 260), seed=s))["integrity_percent"]
              for s in range(20)]
    check(float(np.std(values)) < 0.5, "20 noisy copies of one trace agree (SD %.2f points)" % float(np.std(values)))

    # overlapping peaks are separated
    y = cc.demo_trace(size, [(1520, 6000, 4.5), (1750, 3000, 4.5)], None, seed=4)
    r = cc.analyse_trace(size, y, {"rna_type": "circRNA"})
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
    print("All checks passed.")


if __name__ == "__main__":
    main()
