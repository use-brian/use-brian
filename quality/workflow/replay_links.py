"""Export validated first-link drafts for a separate offline no-link check."""
from browser_campaign import report
from campaign import ROOT, export, get, read_only, records


def main():
    db = read_only(ROOT / "browser2.sqlite3")
    report(db, get(db, 0, 0, "schedule"))
    rows = []
    for row in records(db):
        if "first link" not in row["request"]:
            continue
        draft = get(db, row["round"], row["slot"], "prepare")
        if draft["Error"]:
            raise ValueError("first-link workflow missing")
        rows.append(dict(round=row["round"], slot=row["slot"], workflow=draft["Reply"]))
    if len(rows) != 50:
        raise ValueError("incomplete first-link panel")
    export(ROOT / "browser2-links.csv", rows)


if __name__ == "__main__":
    main()
