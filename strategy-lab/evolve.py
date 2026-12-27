#!/usr/bin/env python3
"""strategy-lab/evolve.py — 자가 진화 파이프라인 실행 진입점(런처)

실제 엔진은 Node(src/evolve.mjs)다. 이 스크립트는:
  - Node 실행 파일을 찾고(NODE_BIN → PATH의 node → 저장소 .node/bin/node)
  - ARENA_API_KEY 가 있으면 그대로 상속(값은 출력하지 않음)
  - src/evolve.mjs 로 인자를 넘긴다.
예시(오프라인·Arena 0원):
    python3 strategy-lab/evolve.py --mc-runs 1000 --quiet
예시(Arena 진단 포함, 예산 상한 $5):
    ARENA_API_KEY=... python3 strategy-lab/evolve.py --mc-runs 1000 --arena --arena-budget 5
"""
import os
import shutil
import subprocess
import sys


def find_node():
    env_node = os.environ.get("NODE_BIN")
    if env_node and os.path.exists(env_node):
        return env_node
    which = shutil.which("node")
    if which:
        return which
    here = os.path.dirname(os.path.abspath(__file__))
    for cand in (
        os.path.join(here, "..", "..", ".node", "bin", "node"),
        os.path.join(here, "..", ".node", "bin", "node"),
        "/workspace/.node/bin/node",
    ):
        if os.path.exists(cand):
            return os.path.abspath(cand)
    raise SystemExit("node 실행 파일을 찾을 수 없습니다. NODE_BIN 환경변수로 지정하세요.")


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    node = find_node()
    entry = os.path.join(here, "src", "evolve.mjs")
    env = dict(os.environ)
    env.setdefault("NODE_NO_WARNINGS", "1")
    args = sys.argv[1:]
    cmd = [node, entry] + args
    print(f"[evolve.py] {node} src/evolve.mjs {' '.join(args)}" + ("  (ARENA_API_KEY set)" if os.environ.get("ARENA_API_KEY") else "  (no ARENA_API_KEY → Arena 단계 생략)"), file=sys.stderr)
    return subprocess.call(cmd, cwd=here, env=env)


if __name__ == "__main__":
    raise SystemExit(main())
