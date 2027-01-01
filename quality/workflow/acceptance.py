"""Audit a frozen comparison and report success without rounding the gate."""
from collections import Counter
from argparse import ArgumentParser

from campaign import LEVELS, ROOT, digest, export, get, read_only, records, summarize, validate


def passing(rows, expected):
    if expected < 1 or len(rows) > expected:
        raise ValueError("incorrect sample size")
    passed = sum(x["score"] > 0 for x in rows)
    required = 19 * expected // 20 + 1
    return dict(passed=passed, required=required, expected=expected,
                success_pct=round(100 * passed / len(rows), 3) if rows else None,
                target_met=passed >= required if len(rows) == expected else None)


def by_version(rows, plan):
    for i, arm in enumerate(plan["arms"], 1):
        key = digest(arm)
        sample = [row for row in rows if row["version"] == key]
        for level in ["all", *LEVELS]:
            group = [row for row in sample if level in ("all", row["difficulty"])]
            count = len(plan["panels"]) * plan["size"] * (len(LEVELS) if level == "all" else 1)
            failures = Counter(row["category"] for row in group if not row["score"])
            yield dict(arm=i, version=key, level=level, **passing(group, count),
                       n=len(group), **{k:v for k,v in summarize(group).items() if k!="n"},
                       failure_categories=" ".join(f"{k}={v}" for k,v in failures.most_common()))


def ranking(row):
    return (-row["passed"], -row["mean"], row["mean_tokens"] or float("inf"), row["arm"])


def main():
    parser = ArgumentParser()
    parser.add_argument("campaign", choices=["difficulty", "external"])
    parser.add_argument("--export", action="store_true")
    parser.add_argument("--partial", action="store_true")
    args = parser.parse_args()
    db = read_only(ROOT / (args.campaign + ".sqlite3"))
    plan = get(db, 0, 0, "schedule")
    if args.partial:
        if args.export:
            parser.error("only a fully audited campaign can be exported")
    else:
        validate(db, plan)
    rows = list(records(db))
    data = list(by_version(rows, plan))
    for row in data:
        if row["level"] == "all":
            print(row)
    if not args.partial:
        best = min((row for row in data if row["level"] == "all"), key=ranking)
        print("Leading version", best["version"])
        for row in data:
            if row["version"] == best["version"] and row["level"] != "all":
                print(row)
        print("All arms", passing(rows, sum(x["expected"] for x in data if x["level"]=="all")))
        for stage in ("prepare", "runtime", "reviewer"):
            counts = [row[stage+"_tokens"] for row in rows]
            print(stage, sum(row[stage+"_calls"] for row in rows), "calls",
                  sum(counts) if None not in counts else "unknown", "tokens")
        print("Runtime fixtures", db.execute(
            """select count(*) from evidence where stage glob 'test[0-9]*'
               and stage not like '%-transport-%'""").fetchone()[0])
    db.close()
    if args.export:
        export(ROOT / (args.campaign + "-acceptance.csv"), data)


if __name__ == "__main__":
    main()
