"""Complete independent reviews of prepared, executed drafts after a cutover."""
from campaign import ROOT, connect, export, get, group, records


def finish(name, exchange):
    db = connect(ROOT / (name + ".sqlite3"))
    pending = db.execute("""
        select d.round, d.slot from evidence d where d.stage='prepare' and not exists (
            select 1 from evidence s where s.round=d.round and s.slot=d.slot and s.stage='score'
        ) order by d.round,d.slot
    """).fetchall()
    def reviews_only(requests):
        if not all(x["op"] == "review" for x in requests):
            raise ValueError("recovery accepts only already executed drafts")
        return exchange(requests)
    for r in sorted({r for r,_ in pending}):
        cfg=get(db,r,0,"config")
        slots=[i for row,i in pending if row==r]
        for offset in range(0,len(slots),5):
            group(db,r,cfg,slots[offset:offset+5],call=reviews_only)
    snapshot=list(records(db))
    path=ROOT/f"{name}-cutover-{len(snapshot)}.csv"
    if not path.exists():
        export(path,snapshot)
    db.close()
