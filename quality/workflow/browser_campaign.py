"""A blinded 50-round test of the production Agent on rendered websites."""
import collections
import os
import sys
from pathlib import Path

from acceptance import passing
from browser_cases import browser_cases
from campaign import (LEVELS, ROOT, REVIEW, ENGINE_CONTRACT, audit_trial, connect,
                      digest, export, get, group, log, read_only, records, save, summarize)
from qualification import SANDBOX_FACTS, audit_qualification, split


def schedule(db,name):
    source=read_only(ROOT/"mcp2.sqlite3")
    before=get(source,0,0,"schedule")
    audit_qualification(source,before)
    rows=list(records(source))
    for subset in (rows[:500],rows[500:]):
        if not passing(subset,500)["target_met"]:
            raise RuntimeError("MCP qualification incomplete")
    source.close()
    planner=Path(__file__).resolve().parents[2]/"backend/planner"
    text=(planner/"builder_instruction.txt").read_text().strip()
    if name!="browser1":
        text+="\n\n"+(planner/"browser_instruction.txt").read_text().strip()
    plan=dict(name=name,model=os.environ["LAB_MODEL"],arms=[dict(format="mcp",system=text)],size=10,
              review=REVIEW,contract=ENGINE_CONTRACT+SANDBOX_FACTS+
              " The browser is an isolated Chromium session. Website URLs are supplied by the event. "
              "Website list items are visible li elements. A browser observation includes their titles, visible text and same-origin links.",
              panels=[browser_cases(i) for i in range(10)])
    if plan["model"]!=before["model"] or (name=="browser1" and plan["arms"]!=before["arms"]):
        raise RuntimeError("unexpected model or initial builder instruction")
    if not get(db,0,0,"schedule"):
        save(db,0,0,"schedule",plan)
    if get(db,0,0,"schedule")!=plan:
        raise RuntimeError("frozen browser run changed")
    return plan


def report(db,plan):
    rows=list(records(db))
    if len(rows)!=500 or len({x["request"] for x in rows})!=500:
        raise ValueError("expected 500 unique requests")
    for r in range(1,51):
        cfg=split(plan,r)
        if cfg!=get(db,r,0,"config") or collections.Counter(x["level"] for x in cfg["cases"])!={k:2 for k in LEVELS}:
            raise ValueError("wrong browser panel")
        for i in range(1,11):
            audit_trial(db,r,i,cfg)
        scores=[get(db,r,i,"score")["score"] for i in range(1,11)]
        if get(db,r,0,"complete")!=dict(mean=sum(scores)/10,zeros=scores.count(0)):
            raise ValueError("incorrect round summary")
    groups=[]
    for level in ["all",*LEVELS]:
        subset=[x for x in rows if level=="all" or x["difficulty"]==level]
        groups.append(dict(level=level,version=digest(plan["arms"][0]),**passing(subset,len(subset)),**summarize(subset)))
    for row in rows:
        draft=get(db,row["round"],row["slot"],"prepare")
        row["mcp_calls"]=len(draft["BuilderTrace"])
        row["mcp_repairs"]=len(draft["Decisions"])-1
    for suffix,data in [("versions",plan["arms"]),("trials",rows),("scores",groups)]:
        dest=ROOT/(plan["name"]+"-"+suffix+".csv")
        if not dest.exists():
            export(dest,data)
    log("Browser suite",groups[0])


def main(name):
    db=connect(ROOT/(name+".sqlite3"))
    plan=schedule(db,name)
    for r in range(1,51):
        if get(db,r,0,"complete"):
            continue
        cfg=split(plan,r)
        if get(db,r,0,"config") is None:
            save(db,r,0,"config",cfg)
        if get(db,r,0,"config")!=cfg:
            raise ValueError("changed configuration")
        log("starting",name,r,digest(cfg))
        for start in (1,6):
            group(db,r,cfg,range(start,start+5))
        scores=[get(db,r,i,"score")["score"] for i in range(1,11)]
        save(db,r,0,"complete",dict(mean=sum(scores)/10,zeros=scores.count(0)))
        log("round complete",r,sum(scores)/10)
    report(db,plan)
    db.close()


if __name__=="__main__":
    main(sys.argv[1])
