#!/usr/bin/env python3
"""Tune config.json for a GitHub Actions run (headless always; optional quick smoke mode)."""
import argparse
import json
from pathlib import Path


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default="config.json")
    ap.add_argument("--quick", action="store_true")
    args = ap.parse_args()

    p = Path(args.config)
    c = json.loads(p.read_text(encoding="utf-8"))
    c["headless"] = True
    if args.quick:
        for key in list(c.get("workers", {})):
            c["workers"][key] = False
        c["workers"]["doDailySet"] = True
        c["workers"]["doClaimBonusPoints"] = True
    p.write_text(json.dumps(c, ensure_ascii=False, indent=2), encoding="utf-8")
    active = [k for k, v in c.get("workers", {}).items() if v]
    print("enabled workers:", ", ".join(active))


if __name__ == "__main__":
    main()
