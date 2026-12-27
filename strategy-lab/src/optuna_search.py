#!/usr/bin/env python3
"""strategy-lab/src/optuna_search.py — Optuna(5.x, MIT) TPE 심층 파라미터 탐색 (선택 기능)

- 기본 evolve.mjs의 결정론적 격자 탐색과 별개로, "더 깊게" 보고 싶은 특정 전략 1건에 대해
  Optuna TPE로 In-Sample(기본: 홀드아웃 IS 70%)에서만 탐색한다(과최적화 방지: 시도 횟수 제한·IS 전용).
- 평가는 Node 엔진(src/optuna_eval.mjs)을 1회 호출해 동일한 백테스트·비용·룩어헤드 규칙을 재사용한다.
- 사용 예:
    python3 src/optuna_search.py --strategy <id> --trials 30 --out out/optuna-<id>.json
- 출력: {"ok":true,"strategyId":..., "bestParams":{...}, "bestValue":..., "bestMetrics":{...}, "trials":N}
"""
import argparse
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
LAB = os.path.dirname(HERE)
NODE = os.environ.get("NODE_BIN") or "node"

MA_RULES = ["PRICE_NEAR_MA20", "MA5_ABOVE_MA20", "GOLDEN_CROSS"]
RSI_BANDS = [(30, 70), (35, 65), (40, 65), (40, 70), (45, 70), (30, 60)]
RR_FINALS = [3.0, 4.0]


def evaluate(strategy_id, params, snapshot=None, prices=None, start=None, end=None, timeout=120):
    cmd = [NODE, os.path.join(HERE, "optuna_eval.mjs"), "--strategy", strategy_id, "--params-json", json.dumps(params)]
    if snapshot:
        cmd += ["--snapshot", snapshot]
    if prices:
        cmd += ["--prices", prices]
    if start and end:
        cmd += ["--start", start, "--end", end]
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if out.returncode != 0:
        raise RuntimeError(out.stderr[-500:] or f"evaluator exit {out.returncode}")
    return json.loads(out.stdout)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--strategy", required=True)
    ap.add_argument("--trials", type=int, default=30)
    ap.add_argument("--seed", type=int, default=20261227)
    ap.add_argument("--snapshot", default=None)
    ap.add_argument("--prices", default=None)
    ap.add_argument("--start", default=None)
    ap.add_argument("--end", default=None)
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    try:
        import optuna
    except Exception as e:  # pragma: no cover
        print(json.dumps({"ok": False, "error": f"optuna unavailable: {e}"}))
        return

    optuna.logging.set_verbosity(optuna.logging.WARNING)

    def objective(trial):
        ma = trial.suggest_categorical("maRule", MA_RULES)
        lo, hi = trial.suggest_categorical("rsiBand", RSI_BANDS)
        stop = trial.suggest_categorical("stopLossPct", [2.5, 3.5, 4.5, 5.5, 7.0])
        rr = trial.suggest_categorical("rr", [1.5, 2.0, 2.5])
        rr_final = trial.suggest_categorical("rrFinal", RR_FINALS)
        vol = trial.suggest_categorical("volumeRatio", [0.8, 1.0, 1.2, 1.5])
        band = trial.suggest_categorical("buyBandPct", [1.0, 2.0, 3.0])
        hold = trial.suggest_categorical("maxHoldDays", [10, 20, 30])
        if rr_final < rr + 0.5:
            rr_final = rr + 0.5
        params = {
            "maRule": ma, "rsiMin": lo, "rsiMax": hi, "volumeRatio": vol, "buyBandPct": band,
            "stopLossPct": stop, "sellTargetPct": round(stop * rr, 1), "takeProfitPct": round(stop * rr_final, 1),
            "filters": {"maxHoldDays": hold},
        }
        res = evaluate(args.strategy, params, args.snapshot, args.prices, args.start, args.end)
        trial.set_user_attr("params", params)
        trial.set_user_attr("metrics", res["metrics"])
        return float(res["objective"])

    sampler = optuna.samplers.TPESampler(seed=args.seed)
    study = optuna.create_study(direction="maximize", sampler=sampler)
    study.optimize(objective, n_trials=args.trials)
    best = study.best_trial
    out = {
        "ok": True,
        "strategyId": args.strategy,
        "optunaVersion": optuna.__version__,
        "trials": len(study.trials),
        "bestValue": best.value,
        "bestParams": best.user_attrs.get("params"),
        "bestMetrics": {k: best.user_attrs.get("metrics", {}).get(k) for k in ["trades", "winRatePct", "profitFactor", "expectancyR", "expectancyPct", "mddPct", "totalReturnPct"]},
        "note": "IS 전용 탐색 — OOS는 evolve.mjs 게이트에서만 검증",
    }
    text = json.dumps(out, ensure_ascii=False)
    if args.out:
        os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text)
    print(text)


if __name__ == "__main__":
    main()
