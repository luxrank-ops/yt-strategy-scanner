#!/usr/bin/env python3
"""strategy-lab/src/quantstats_bridge.py — QuantStats(0.0.86, Apache-2.0) 성과지표 교차검증 브리지

용도: 우리 Node 백테스트 엔진의 자산곡선/거래 목록을 QuantStats로 다시 계산해
      샤프·소르티노·MDD·Profit Factor·승률을 교차검증하고 차이를 기록한다.
입력 JSON: {"dates": ["YYYY-MM-DD", ...], "equity": [1.0, ...], "tradesRetPct": [...], "tradesPerYear": 12.3, "lab": {"sharpe":..,"sortino":..,"mddPct":..,"profitFactor":..,"winRatePct":..}}
출력 JSON: {"ok": true, "quantstats": {...}, "diffs": {...}}
"""
import argparse
import json
import sys

try:
    import pandas as pd
    import quantstats as qs
except Exception as e:  # pragma: no cover
    print(json.dumps({"ok": False, "error": f"quantstats unavailable: {e}"}))
    sys.exit(0)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="inp", required=True)
    ap.add_argument("--out", dest="out", default="")
    args = ap.parse_args()
    with open(args.inp, encoding="utf-8") as f:
        data = json.load(f)
    dates = data.get("dates") or []
    equity = data.get("equity") or []
    trades_ret = data.get("tradesRetPct") or []
    tpy = data.get("tradesPerYear") or max(1.0, float(len(trades_ret)))
    lab = data.get("lab") or {}
    if len(dates) != len(equity) or len(equity) < 2:
        res = {"ok": False, "error": "equity curve too short"}
    else:
        prices = pd.Series(equity, index=pd.to_datetime(dates), dtype=float).sort_index()
        prices = prices[~prices.index.duplicated(keep="last")]
        returns = prices.pct_change().dropna()
        if len(returns) < 2:
            res = {"ok": False, "error": "returns too short"}
        else:
            q = {
                "sharpe": round(float(qs.stats.sharpe(returns, periods=tpy, annualize=True)), 4),
                "sortino": round(float(qs.stats.sortino(returns, periods=tpy, annualize=True)), 4),
                "maxDrawdownPct": round(float(qs.stats.max_drawdown(prices)) * 100, 3),
                "profitFactor": round(float(qs.stats.profit_factor(returns)), 4) if len(returns[returns > 0]) and len(returns[returns < 0]) else None,
                "winRatePct": round(float(qs.stats.win_rate(returns)) * 100, 2),
                "payoffRatio": round(float(qs.stats.payoff_ratio(returns)), 4) if len(returns[returns < 0]) else None,
                "volatilityPct": round(float(qs.stats.volatility(returns, periods=tpy, annualize=True)) * 100, 3),
                "calmar": round(float(qs.stats.calmar(returns, periods=tpy)), 4),
                "nReturns": int(len(returns)),
                "quantstatsVersion": getattr(qs, "__version__", "unknown"),
            }
            diffs = {}
            for qk, lk in [("sharpe", "sharpe"), ("sortino", "sortino"), ("maxDrawdownPct", "mddPct"), ("profitFactor", "profitFactor"), ("winRatePct", "winRatePct")]:
                if lk in lab and lab[lk] is not None and q.get(qk) is not None:
                    diffs[qk] = round(float(q[qk]) - float(lab[lk]), 4)
            res = {"ok": True, "quantstats": q, "diffs": diffs, "note": "periods=tradesPerYear(거래 빈도 연환산) — Node 엔진과 동일 가정"}
    text = json.dumps(res, ensure_ascii=False)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text)
    else:
        print(text)


if __name__ == "__main__":
    main()
