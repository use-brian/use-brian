"""Read the campaign database without modifying it. Export append-safe snapshots."""
import csv
import hashlib
import json
import sqlite3
import sys
from collections import defaultdict
from pathlib import Path
from cases import check, panel
from run import ROOT, get, review_history, stats, verdict_from
from evolve import finalist


def digest(c):
    return hashlib.sha256((c["format"]+"\n"+c["system"]).encode()).hexdigest()[:12]


def records(db):
    for r,i,stamp,raw in db.execute("select round,slot,created_at,data from evidence where stage='score' order by round,slot"):
        record=json.loads(raw)
        config=get(db,r,0,"config")
        case=config["cases"][i-1]
        verdict=record["review"]
        yield dict(round=r,slot=i,date=stamp,panel=config["panel"],version=digest(config),
                   model=config["model"],catalog=config["format"],industry=case["sector"],
                   difficulty=case["level"],apps=" ".join(case["apps"]),request=case["request"],
                   score=record["score"],issues=" | ".join(record["issues"]),category=verdict["category"],
                   feedback=verdict["feedback"],advice=verdict["advice"],
                   tokens_per_point=record["tokens_per_point"],
                   **{f"{stage}_{key}":v for stage in ["prepare","runtime","reviewer"] for key,v in record[stage].items()})


def export(path,rows):
    if not rows:
        return
    with path.open("x",encoding="utf-8",newline="") as f:
        writer=csv.DictWriter(f,fieldnames=rows[0].keys())
        writer.writeheader()
        for row in rows:
            writer.writerow({k:"'"+v if isinstance(v,str) and v.lstrip().startswith(("=","+","-","@")) else v
                             for k,v in row.items()})


def summarize(rows):
    if not rows:
        return {}
    score=sum(x["score"] for x in rows)
    tokens=[x["prepare_tokens"] for x in rows]
    return dict(n=len(rows),mean=round(score/len(rows),2),broken=sum(x["score"]==0 for x in rows),
                tokens_per_point=round(sum(tokens)/score,2) if score and all(tokens) else None,
                mean_tokens=round(sum(tokens)/len(rows),1) if all(tokens) else None,
                mean_seconds=round(sum(x["prepare_seconds"] for x in rows)/len(rows),2))


def audit_builder_calls(draft):
    turns = draft.get("Decisions") or []
    calls = draft.get("BuilderTrace") or []
    if not 1 <= len(turns) <= 4 or len(turns) != len(draft["Calls"] or []):
        raise ValueError("incomplete builder decision history")
    if not calls or calls[0].get("tool") != "discover" or len(calls)>97:
        raise ValueError("missing discovery or exceeded builder call budget")
    actions = []
    for step in calls[1:]:
        op = step["tool"]
        if op not in ("begin","add_action","branch","validate"):
            raise ValueError("non-authoring tool used")
        if step.get("failure"):
            continue
        if op == "begin":
            actions.clear()
        elif op == "add_action":
            args = step["args"]
            if args.get("replace"):
                actions[args["replace"]-1] = args["action"]
            else:
                actions.append(args["action"])
    if not draft["Error"]:
        workflow = draft["Result"]["workflow"]
        if (calls[-1].get("tool")!="validate" or calls[-1].get("valid") is not True
                or calls[-1].get("failure") or not actions or actions!=workflow.get("actions")
                or workflow!=json.loads(draft["Reply"])):
            raise ValueError("compiled draft does not match the validated MCP trace")


def audit_trial(db,r,i,config):
    case=config["cases"][i-1]
    score=get(db,r,i,"score")
    draft=get(db,r,i,"prepare")
    if (not draft or not score or draft["Failed"] or draft["System"]!=config["system"]
            or draft["Model"]!=config["model"]):
        raise ValueError(f"draft evidence missing {r}/{i}")
    if config.get("format")=="mcp":
        audit_builder_calls(draft)
    elif len(draft["Calls"] or [])!=1:
        raise ValueError(f"unexpected draft calls {r}/{i}")
    reviews=review_history(db,r,i)
    if not reviews or any(x["Failed"] or x["Model"]!=config["model"] or len(x["Calls"] or [])!=1
                           for x in reviews):
        raise ValueError(f"review missing {r}/{i}")
    verdict=verdict_from(reviews[-1]["Reply"])
    if not verdict or verdict!=score["review"]:
        raise ValueError(f"review mismatch {r}/{i}")
    issues=[]
    tests=[]
    if draft["Error"]:
        issues.append(draft["Error"])
    else:
        for k,fixture in enumerate(case["tests"]):
            trace=get(db,r,i,"test"+str(k))
            if not trace or trace["Failed"] or trace["Model"]!=config["model"]:
                raise ValueError(f"missing runtime trace {r}/{i}")
            tests.append(trace)
            failure=check(draft["Result"]["workflow"],case,fixture,trace)
            if failure:
                issues.append(failure)
    expected=0 if issues or verdict["broken"] else verdict["score"]
    if issues!=score["issues"] or expected!=score["score"]:
        raise ValueError(f"score inconsistent with trace {r}/{i}")
    for key,responses in (("prepare",[draft]),("runtime",tests),("reviewer",reviews)):
        if stats(responses)!=score[key]:
            raise ValueError(f"{key} usage mismatch {r}/{i}")
    tokens=score["prepare"]["tokens"]
    cost=round(tokens/expected,2) if expected and tokens else None
    if score["tokens_per_point"]!=cost:
        raise ValueError(f"cost mismatch {r}/{i}")


def audit(db,rows):
    if len(rows)!=500 or {(x["round"],x["slot"]) for x in rows}!={(r,i) for r in range(1,51) for i in range(1,11)}:
        raise ValueError("500 distinct reviewed drafts required")
    baseline=get(db,1,0,"config")
    candidate=get(db,finalist(db,get),0,"config")
    if digest(candidate)==digest(baseline):
        raise ValueError("blind comparison needs two different prompts")
    for r in range(1,51):
        config=get(db,r,0,"config")
        done=get(db,r,0,"complete")
        expected_panel=((r-1)//2)%5 if r<=40 else 5+(r-41)//2
        if (not done or not config or config["panel"]!=expected_panel
                or config["cases"]!=json.loads(json.dumps(panel(expected_panel)))):
            raise ValueError(f"incomplete or mismatched round {r}")
        if config["model"]!=baseline["model"] or config["review"]!=baseline["review"]:
            raise ValueError(f"model or reviewer changed {r}")
        if r>40 and digest(config)!=digest((baseline,candidate,candidate,baseline)[(r-41)%4]):
            raise ValueError(f"unexpected blind version {r}")
        for i in range(1,11):
            audit_trial(db,r,i,config)
        scores=[get(db,r,i,"score")["score"] for i in range(1,11)]
        if done!={"mean":sum(scores)/10,"zeros":scores.count(0)}:
            raise ValueError(f"wrong aggregate {r}")
    return True


def main():
    db=sqlite3.connect(f"file:{ROOT}/campaign.sqlite3?mode=ro",uri=True)
    db.execute("begin")
    rows=list(records(db))
    groups=defaultdict(list)
    for row in rows:
        groups[row["round"]].append(row)
    versions=[]
    for r,group in groups.items():
        config=get(db,r,0,"config")
        s=summarize(group)
        versions.append(dict(round=r,version=digest(config),**s,reason=config["reason"],system=config["system"]))
        print(r,digest(config),s)
    print("All",summarize(rows))
    if len(rows)==500:
        audit(db,rows)
        baseline=rows[0]["version"]
        for version in sorted({x["version"] for x in rows if x["round"]>40}):
            tests=[x for x in rows if x["round"]>40 and x["version"]==version]
            print("Blind panel",version,"baseline" if version==baseline else "candidate",summarize(tests))
            for level in sorted({x["difficulty"] for x in tests}):
                print(level,summarize([x for x in tests if x["difficulty"]==level]))
    if "--export" in sys.argv:
        export(ROOT/f"trials-{len(rows)}.csv",rows)
        export(ROOT/f"versions-{len(rows)}.csv",versions)


if __name__=="__main__":
    main()
