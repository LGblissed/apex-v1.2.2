"""Independently reconstruct and check each reported observed snapshot with Fractions."""
import json
import sys
from bisect import bisect_left
from fractions import Fraction
from itertools import accumulate
from pathlib import Path


def check_number(observed, expected, label, tolerance=1e-6):
    if expected is None:
        assert observed is None, (label, observed)
    else:
        assert abs(float(expected) - observed) < tolerance, (label, expected, observed)


def verify(replay, report):
    states = replay['states']
    fills = replay['fills']
    funding = replay.get('funding')
    trajectory = report['trajectory']
    assert len(states) == len(trajectory), ('trajectory length', len(states), len(trajectory))

    opening = Fraction(states[0]['position']) * Fraction(states[0]['mark'])
    fill_times = [fill['ts'] for fill in fills]
    funding_times = [event['ts'] for event in funding or []]
    cash = list(accumulate((Fraction(fill['delta']) * Fraction(fill['price']) for fill in fills), initial=0))
    fees = list(accumulate((Fraction(fill['fee'] or 0) for fill in fills), initial=0))
    payments = list(accumulate((Fraction(event['payment']) for event in funding or []), initial=0))
    first_unknown_fee = next((fill['ts'] for fill in fills if fill['fee'] is None), None)

    peak_gross = peak_net = max_gross_drawdown = max_net_drawdown = max_notional = 0
    for state, row in zip(states, trajectory, strict=True):
        ts = state['ts']
        assert ts == row['ts'], ('snapshot timestamp', ts, row['ts'])
        position = Fraction(state['position'])
        mark = Fraction(state['mark'])
        notional = position * mark
        fill_count = bisect_left(fill_times, ts)
        gross = notional - opening - cash[fill_count]
        peak_gross = max(peak_gross, gross)
        max_gross_drawdown = max(max_gross_drawdown, peak_gross - gross)
        max_notional = max(max_notional, abs(notional))

        net = None
        if funding is not None and (first_unknown_fee is None or ts <= first_unknown_fee):
            net = gross - fees[fill_count] + payments[bisect_left(funding_times, ts)]
            peak_net = max(peak_net, net)
            max_net_drawdown = max(max_net_drawdown, peak_net - net)
        check_number(row['position'], position, ('position', ts), 1e-9)
        check_number(row['mark'], mark, ('mark', ts), 1e-9)
        check_number(row['gross'], gross, ('gross', ts))
        check_number(row['net'], net, ('net', ts))
        check_number(row['grossDrawdown'], peak_gross - gross, ('gross drawdown', ts))

    if funding is None or first_unknown_fee is not None:
        max_net_drawdown = None
    risk = report['snapshotRisk']
    check_number(risk['maxGrossDrawdown'], max_gross_drawdown, 'max gross drawdown')
    check_number(risk['maxNetDrawdown'], max_net_drawdown, 'max net drawdown')
    check_number(risk['maxObservedNotional'], max_notional, 'max observed notional')
    print(f'PASS rational snapshot oracle: {len(states)} keyed snapshots, drawdowns and peak exposure')


if __name__ == '__main__':
    verify(*(json.loads(Path(path).read_text(encoding='utf-8')) for path in sys.argv[1:]))
