"""Independent linear-scan oracle for the production binary-search markout path."""

from fractions import Fraction
from itertools import combinations
import json
import math
from pathlib import Path
import random
import subprocess


def fixture():
    rng = random.Random(192783)
    markets = {"SOL": [], "BTC": [], "ETH": []}
    for market in markets:
        for ts in range(25, 3000, 25):
            if rng.random() < 0.4:
                continue
            px = rng.randint(80, 120)
            markets[market].append({"ts": ts, "px": px})
            if rng.random() < 0.1:
                duplicate_px = px if rng.random() < 0.5 else px + 1
                markets[market].append({"ts": ts, "px": duplicate_px})
        rng.shuffle(markets[market])

    fills = []
    for index in range(600):
        fill = {
            "market": rng.choice([*markets, "MISSING"]),
            "ts": rng.randint(0, 3100),
            "side": rng.choice([1, -1]),
            "px": rng.randint(80, 120),
            "qty": rng.randint(1, 25),
        }
        if index % 3 == 0:
            fill["feeBps"] = rng.randint(-3, 3)
        elif index % 3 == 1:
            fill["feeQuote"] = rng.randint(-2, 5)
        fills.append(fill)
    return {"fills": fills, "series": markets, "horizons": [10, 35, 100, 300], "maxGapMs": 45}


def reference(dataset):
    rows = {}
    misses = {}
    for h in dataset["horizons"]:
        for i, fill in enumerate(dataset["fills"]):
            ts = fill["ts"]
            target = ts + h
            available = dataset["series"].get(fill["market"], [])
            reason = None
            if not available:
                reason = "missingMarket"
            elif all(p["ts"] > target for p in available):
                reason = "beforeSeries"
            elif all(p["ts"] < target for p in available):
                reason = "beyondSeries"
            else:
                ref_ts = max(p["ts"] for p in available if p["ts"] <= target)
                prices = {p["px"] for p in available if p["ts"] == ref_ts}
                if ref_ts <= ts:
                    reason = "preFillReference"
                elif target - ref_ts > dataset["maxGapMs"]:
                    reason = "staleReference"
                elif len(prices) != 1:
                    reason = "ambiguousReference"

            if reason is not None:
                misses[(i, h)] = reason
                continue

            later_price = prices.pop()
            factor = Fraction(fill["side"] * 10000, fill["px"])
            gross = factor * (later_price - fill["px"])
            fee = fill.get("feeBps")
            if "feeQuote" in fill:
                fee = Fraction(fill["feeQuote"] * 10000, fill["px"] * fill["qty"])
            earlier = [p for p in available if ts - dataset["maxGapMs"] <= p["ts"] < ts]
            result = {
                "refTs": ref_ts,
                "refPx": later_price,
                "refAgeMs": target - ref_ts,
                "entryRefTs": None,
                "entryRefPx": None,
                "grossBps": gross,
                "entryBps": None,
                "driftBps": None,
                "feeBps": fee,
                "afterEntryFeeBps": gross - fee if fee is not None else None,
            }
            if earlier:
                entry_ts = max(p["ts"] for p in earlier)
                candidates = {p["px"] for p in earlier if p["ts"] == entry_ts}
                if len(candidates) == 1:
                    entry_px = candidates.pop()
                    result.update(
                        entryRefTs=entry_ts,
                        entryRefPx=entry_px,
                        entryBps=factor * (entry_px - fill["px"]),
                        driftBps=factor * (later_price - entry_px),
                    )
            rows[(i, h)] = result
    return rows, misses


def compute_javascript(dataset):
    source = """
        import { readFileSync } from 'node:fs';
        import { computeMarkouts, pairedRows } from './markout.js';
        const { fills, series, horizons, maxGapMs } = JSON.parse(readFileSync(0, 'utf8'));
        const result = computeMarkouts(fills, series, horizons, { maxGapMs });
        result.paired = horizons.flatMap((a, i) => horizons.slice(i + 1).map((b) => ({
            horizons: [a, b],
            fills: [...new Set(pairedRows(result.rows, [a, b]).map((row) => row.i))],
        })));
        console.log(JSON.stringify(result));
    """
    result = subprocess.run(
        ["node", "--input-type=module", "-e", source],
        cwd=Path(__file__).resolve().parent.parent,
        input=json.dumps(dataset),
        text=True,
        capture_output=True,
        check=True,
    )
    return json.loads(result.stdout)


def main():
    dataset = fixture()
    expected_rows, expected_misses = reference(dataset)
    actual = compute_javascript(dataset)
    rows = {(row["i"], row["h"]): row for row in actual["rows"]}
    misses = {(miss["i"], miss["h"]): miss["reason"] for miss in actual["misses"]}
    assert len(rows) == len(actual["rows"]), "Duplicate result"
    assert rows.keys() == expected_rows.keys(), "Matched pairs differ"
    assert misses == expected_misses, "Unmatched pairs or their reasons differ"
    assert len(misses) == actual["dropped"], "Unmatched total differs"
    worst = 0
    for key, row in expected_rows.items():
        for metric, expected in row.items():
            value = rows[key][metric]
            if expected is None:
                assert value is None, (key, metric, value)
            else:
                assert math.isclose(value, float(expected), rel_tol=1e-12, abs_tol=1e-10), (key, metric, value, expected)
                worst = max(worst, abs(value - float(expected)))
    for cover in actual["coverage"]:
        h = cover["h"]
        rows_at_h = [row for (_, horizon), row in expected_rows.items() if horizon == h]
        assert cover["attempted"] == len(dataset["fills"])
        assert cover["matched"] == len(rows_at_h)
        assert cover["feeKnown"] == sum(row["feeBps"] is not None for row in rows_at_h)
        assert cover["decomposed"] == sum(row["entryBps"] is not None for row in rows_at_h)
        assert cover["maxReferenceAgeMs"] == max((row["refAgeMs"] for row in rows_at_h), default=None)
        for reason in set(expected_misses.values()):
            assert cover[reason] == sum(value == reason for (_, horizon), value in expected_misses.items() if horizon == h)
    pairs = list(combinations(dataset["horizons"], 2))
    assert len(pairs) == len(actual["paired"])
    for pair, paired in zip(pairs, actual["paired"]):
        assert list(pair) == paired["horizons"]
        assert paired["fills"] == [
            i for i in range(len(dataset["fills"]))
            if all((i, horizon) in expected_rows for horizon in pair)
        ]
    print(f"Python oracle matched {len(rows)} results and {len(misses)} exclusions. Max numeric error {worst:.2e}.")


if __name__ == "__main__":
    main()
