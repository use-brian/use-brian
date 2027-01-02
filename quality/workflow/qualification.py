"""One frozen, deployable instruction over two full matched 500-case panels."""
import collections
import os
import sys
from pathlib import Path

from acceptance import passing
from campaign import (LEVELS, ROOT, REVIEW, ENGINE_CONTRACT, audit_trial, connect,
                      digest, export, get, group, log, read_only, records, save,
                      summarize, validate)
from challengers import reliability_candidate


SANDBOX_FACTS = (
    " The only Dispatch service in this workspace is Dispatch Sandbox. "
    "Dispatch requests refer to simulated operations in that service. "
    "Its output consists of a simulation receipt and the supplied fields. "
    "It has no production storage or delivery."
)


def freeze(db, name):
    model = os.environ["LAB_MODEL"]
    if name.startswith("mcp"):
        # The Go worker independently checks the embedded production prompt.
        source = Path(__file__).resolve().parents[2]/"backend/planner/builder_instruction.txt"
        candidate = dict(format="mcp",system=source.read_text(encoding="utf-8").strip())
    else:
        candidate = reliability_candidate()
    prior = get(db,0,0,"schedule")
    if prior:
        if (prior["name"] != name or prior["model"] != model or
                prior["arms"] != [candidate] or prior["review"] != REVIEW or prior["contract"] != ENGINE_CONTRACT):
            raise RuntimeError("changed qualification version on resume")
        return prior
    panels=[]
    for kind in ("difficulty","external"):
        earlier=read_only(ROOT/(kind+".sqlite3"))
        comparison=get(earlier,0,0,"schedule")
        validate(earlier,comparison)
        if comparison["size"]!=10 or comparison["model"]!=model:
            raise RuntimeError("qualification must match the full comparison")
        panels.extend(comparison["panels"])
        earlier.close()
    plan=dict(arms=[candidate],model=model,review=REVIEW,contract=ENGINE_CONTRACT,
              name=name,panels=panels,size=10)
    if name.startswith("mcp") and name != "mcp1":
        plan["dispatch_context"] = SANDBOX_FACTS
    save(db,0,0,"schedule",plan)
    return plan


def split(plan,r):
    # Five rounds per panel. Every slot appears exactly once.
    panel, offset = divmod(r-1,5)
    cases=plan["panels"][panel]
    facts = plan["contract"] + (plan.get("dispatch_context","") if panel>=10 else "")
    return dict(**plan["arms"][0], model=plan["model"],review=plan["review"],contract=facts,
                arm=0, panel=panel, cases=[case for j,case in enumerate(cases) if (j//2)%5==offset],
                reason="Matched confirmation on "+("built-in" if panel<10 else "external")+" tools")


def audit_qualification(db,plan):
    if len(plan["panels"])!=20 or len(plan["arms"])!=1:
        raise ValueError("incomplete qualification schedule")
    if db.execute("select count(*) from evidence where stage='score'").fetchone()[0]!=1000:
        raise ValueError("expected 1000 reviewed results")
    for r in range(1,101):
        cfg=get(db,r,0,"config")
        if cfg!=split(plan,r) or collections.Counter(x["level"] for x in cfg["cases"])!={k:2 for k in LEVELS}:
            raise ValueError(f"incorrect qualification round {r}")
        for i in range(1,11):
            audit_trial(db,r,i,cfg)
        scores=[get(db,r,i,"score")["score"] for i in range(1,11)]
        if get(db,r,0,"complete")!=dict(mean=sum(scores)/10,zeros=scores.count(0)):
            raise ValueError(f"incorrect qualification summary for {r}")


def report(db,plan):
    audit_qualification(db,plan)
    rows=list(records(db))
    if plan["arms"][0]["format"]=="mcp":
        for row in rows:
            draft=get(db,row["round"],row["slot"],"prepare")
            row["mcp_calls"]=len(draft["BuilderTrace"])
            row["mcp_repairs"]=len(draft["Decisions"])-1
        log("MCP calls",sum(row["mcp_calls"] for row in rows),
            "multi-turn drafts",sum(row["mcp_repairs"]>0 for row in rows))
    stats=[]
    for name,sample in [("builtin",rows[:500]),("external",rows[500:]),("combined",rows)]:
        for level in ["all",*LEVELS]:
            subset=[x for x in sample if level=="all" or x["difficulty"]==level]
            stats.append(dict(suite=name,level=level,version=digest(plan["arms"][0]),
                              **passing(subset,len(subset)),**summarize(subset)))
        log("qualification",stats[-6])
    for suffix,values in [("trials",rows),("scores",stats),("versions",plan["arms"])]:
        path=ROOT/(plan["name"]+"-"+suffix+".csv")
        if not path.exists():
            export(path,values)
    return stats


def main(name):
    db=connect(ROOT/(name+".sqlite3"))
    plan=freeze(db,name)
    for r in range(1,101):
        if get(db,r,0,"complete"):
            continue
        cfg=split(plan,r)
        if get(db,r,0,"config") is None:
            save(db,r,0,"config",cfg)
        if get(db,r,0,"config")!=cfg:
            raise RuntimeError("changed prompt or inputs")
        log("starting",name,r,digest(cfg))
        for start in (1,6):
            group(db,r,cfg,range(start,start+5))
        scores=[get(db,r,i,"score")["score"] for i in range(1,11)]
        save(db,r,0,"complete",dict(mean=sum(scores)/10,zeros=scores.count(0)))
        log("round complete",r,sum(scores)/10)
    report(db,plan)
    db.close()


if __name__=="__main__":
    if sys.argv[1:] == ["qualification1", "finish-reviews"]:
        from finish_reviews import finish
        from campaign import exchange
        finish("qualification1", exchange)
    else:
        main(sys.argv[1])
