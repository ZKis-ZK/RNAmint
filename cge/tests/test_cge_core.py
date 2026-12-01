"""Checks of cge_core.py on artificial traces. Run with:  python tests/test_cge_core.py"""

import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import cge_core as cc


def known_integrity(size, peak_size, height, sigma, smear):
    """Share of the area that belongs to a Gaussian of known height and width."""
    clean = cc.demo_trace(size, [(peak_size, height, sigma)], smear, seed=0, background=0.0, noise=0.0)
    u = np.arange(len(size), dtype=float)
    clean -= cc.gaussian(u, 2500.0, cc.index_of_size(size, 15.0), 3.0)      # take the marker out
    lo = int(np.searchsorted(size, 100.0))
    hi = int(math.floor(cc.index_of_size(size, 1.175 * peak_size)))
    return 100.0 * height * sigma * math.sqrt(2 * math.pi) / float(np.trapezoid(clean[lo:hi + 1]))


def check(condition, message):
    if not condition:
        raise AssertionError(message)
    print("ok   " + message)


def main():
    size = cc.demo_axis()

    # a single clean peak is close to 100 %
    for peak_size in (150, 400, 1040, 4300, 9500, 14000):
        y = cc.demo_trace(size, [(peak_size, 5000, 5.0)], None, seed=1)
        r = cc.analyse_trace(size, y)
        check(r["status"] in ("ok", "flagged") and abs(r["integrity_percent"] - 100) < 3,
              "clean peak at %d nt reads %.1f %% (expected 100)" % (peak_size, r["integrity_percent"]))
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

    # overlapping peaks are separated
    y = cc.demo_trace(size, [(1520, 6000, 4.5), (1750, 3000, 4.5)], None, seed=4)
    r = cc.analyse_trace(size, y, {"rna_type": "circRNA"})
    shares = sorted(p["percent_of_total"] for p in r["peaks"])
    check(len(r["peaks"]) == 2 and abs(shares[1] - 66.7) < 3 and abs(shares[0] - 33.3) < 3,
          "two overlapping peaks read %.1f %% and %.1f %% (expected 66.7 and 33.3)" % (shares[1], shares[0]))

    # blank and ladder
    r = cc.analyse_trace(size, cc.demo_trace(size, [], None, seed=5))
    check(r["status"] == "no_peak", "a blank has no peak")
    parsed = cc.parse_prosize_csv(cc.demo_csv(), "demo.csv")
    results = cc.analyse_parsed(parsed)
    check(results[-1]["status"] == "skipped", "the ladder is not analysed")

    # guesses
    guesses = [r.get("type_guess") for r in results[:10]]
    check(guesses == ["mRNA", "mRNA", "mRNA", "mRNA", "saRNA", "saRNA", "saRNA", "circRNA", "circRNA", "mRNA"],
          "RNA types are guessed from the name and the size: %s" % guesses)
    check(results[9]["type_confident"] is False, "a second peak lowers the confidence of an mRNA guess")

    # choices of the user
    r = cc.analyse_trace(size, parsed["traces"][7]["y"], {"rna_type": "circRNA"}, {"main_size_nt": 1750})
    check(abs(r["main_size_nt"] - 1750) < 40, "the user can pick another main peak (%.0f nt)" % r["main_size_nt"])

    # file formats
    text = cc.demo_csv().replace(",", ";").replace(".", ",")
    check(len(cc.parse_prosize_csv(text)["traces"]) == 12, "a file with semicolons and decimal commas is read")
    try:
        cc.parse_prosize_csv("a,b\n1,2\n")
        check(False, "a file that is not an electropherogram is refused")
    except ValueError:
        check(True, "a file that is not an electropherogram is refused")
    print("All checks passed.")


if __name__ == "__main__":
    main()
