"""Frozen, counterbalanced follow-up comparisons using the original reviewer."""
import collections
import json
import os
import sqlite3
import sys
import time

from evolve import finalist
from report import audit, audit_trial, digest, export, records, summarize
from run import ENGINE_CONTRACT, REVIEW, ROOT, connect, get, log, save, stamp, trial
from difficulty import LEVELS, difficulty_cases


def read_only(path):
    db=sqlite3.connect(f"file:{path}?mode=ro",uri=True)
    db.execute("begin")
    return db


def candidates(source):
    """Freeze arms once. Exclude duplicate prompts and catalog combinations."""
    original=get(source,1,0,"config")
    selected=get(source,finalist(source,get),0,"config")
    development=list(records(source))[:400]
    configs={}
    for r in range(1,41):
        item=get(source,r,0,"config")
        configs[digest(item)]=item
    scores={key:summarize([x for x in development if x["version"]==key]) for key in configs}
    arms=[]
    def add(c):
        if digest(c) not in [digest(x) for x in arms]:
            arms.append({key:c[key] for key in ("format","system")})
    add(selected)
    add(original)
    ranked=sorted(scores,key=lambda k:(scores[k]["broken"]/scores[k]["n"],-scores[k]["mean"],
                                        scores[k]["mean_tokens"] or float("inf")))
    for family in ("guided","compact"):
        other=next((k for k in ranked if configs[k]["format"]==family and
                    k not in {digest(x) for x in arms}),None)
        if other:
            add(configs[other])
    for key in sorted(ranked,key=lambda k:scores[k]["mean_tokens"] or float("inf")):
        if len(arms)==5:
            break
        if scores[key]["mean"]>=80:
            add(configs[key])
    for key in ranked:
        if len(arms)==5:
            break
        add(configs[key])
    if len(arms)!=5:
        raise ValueError("five distinct candidates required")
    return arms


def schedule(db,name,size):
    stored=get(db,0,0,"schedule")
    if stored:
        if (stored["model"]!=os.environ["LAB_MODEL"] or stored["name"]!=name or stored["size"]!=size
                or stored["review"]!=REVIEW):
            raise RuntimeError("refuse to mix campaigns, settings, models or reviewers")
        return stored
    source=read_only(ROOT/"campaign.sqlite3")
    audit(source,list(records(source)))
    if get(source,1,0,"config")["model"]!=os.environ["LAB_MODEL"]:
        raise ValueError("different model from development")
    arms=candidates(source)
    source.close()
    generate=difficulty_cases
    if name=="external":
        from external_cases import external_cases
        generate=external_cases
        earlier=read_only(ROOT/"difficulty.sqlite3")
        validate(earlier,get(earlier,0,0,"schedule"))
        from acceptance import by_version, ranking
        from challengers import challengers
        prior=get(earlier,0,0,"schedule")
        best=min((x for x in by_version(list(records(earlier)),prior) if x["level"]=="all"),key=ranking)
        arms=challengers(prior["arms"][best["arm"]-1])
        earlier.close()
    panels=[generate(k,size) for k in range(10)]
    result=dict(name=name,size=size,model=os.environ["LAB_MODEL"],arms=arms,
                panels=panels,review=REVIEW,contract=ENGINE_CONTRACT)
    save(db,0,0,"schedule",result)
    return get(db,0,0,"schedule")


def config_for(plan,r):
    # Every arm sees every panel. Rotate presentation order between panels.
    panel=(r-1)//5
    arm=(panel+r-1)%5
    return dict(**plan["arms"][arm],panel=panel,cases=plan["panels"][panel],
                model=plan["model"],review=plan["review"],contract=plan["contract"],
                arm=arm,reason=f'Frozen comparison, arm {arm+1}')


class Missing(Exception):
    def __init__(self,slot,key,args):
        self.slot,self.key,self.args_for_model=slot,key,args


def cached(db,r,i,key,**args):
    entry=get(db,r,i,key)
    if entry is None:
        raise Missing(i,key,args)
    return entry


def exchange(requests):
    print(json.dumps(requests,ensure_ascii=False),flush=True)
    results=json.loads(input())
    if len(results)!=len(requests):
        raise RuntimeError("partial group")
    return results


def group(db,r,config,slots,call=exchange):
    failures=collections.Counter()
    reviews=collections.Counter()
    while True:
        waiting=[]
        for i in slots:
            try:
                trial(db,r,i,config,config["cases"][i-1],fetch=cached)
            except Missing as request:
                waiting.append(request)
        if not waiting:
            break
        if len(waiting)>5:
            raise ValueError("too many concurrent turns")
        if any(item.key.startswith("review") and reviews[item.slot]>=3 for item in waiting):
            raise RuntimeError("three malformed reviewer replies, resume from saved results")
        responses=call([item.args_for_model for item in waiting])
        retry=0
        faults=[]
        for item,response in zip(waiting,responses,strict=True):
            i,key=item.slot,item.key
            if response["Model"]!=config["model"]:
                raise RuntimeError("model changed")
            response["wall_seconds"]=round(response.pop("WallSeconds"),3)
            if response.get("Infrastructure") or response["Error"].startswith("seed:"):
                save(db,r,i,"infrastructure-"+key+"-"+stamp(),response)
                faults.append((r,i,key))
                continue
            if response["Failed"]:
                save(db,r,i,key+"-transport-"+stamp(),response)
                failures[i,key]+=1
                retry=max(retry,failures[i,key])
                continue
            if key.startswith("review"):
                reviews[i]+=1
            save(db,r,i,key,response)
        # Keep the rest of the batch even if one workspace was unavailable.
        if faults:
            raise RuntimeError(f"fixture or storage failure at {faults}, no score assigned")
        if retry:
            log("transport retry",r,retry)
            if retry>=4:
                raise RuntimeError("model unavailable, saved previous stages")
            time.sleep([5,20,60][retry-1])
    for i in slots:
        audit_trial(db,r,i,config)


def validate(db,plan):
    if not plan or len(plan["arms"])!=5 or len({digest(a) for a in plan["arms"]})!=5:
        raise ValueError("missing frozen candidates")
    n=plan["size"]*5
    count=db.execute("select count(*) from evidence where stage='score'").fetchone()[0]
    if count!=50*n:
        raise ValueError(f"incomplete campaign: {count}/{50*n}")
    for r in range(1,51):
        config=get(db,r,0,"config")
        if config!=config_for(plan,r) or len(config["cases"])!=n:
            raise ValueError(f"incorrect arm, prompt or fixtures at round {r}")
        levels=collections.Counter(x["level"] for x in config["cases"])
        if levels!={level:plan["size"] for level in LEVELS}:
            raise ValueError("incomplete difficulty coverage")
        for i in range(1,n+1):
            audit_trial(db,r,i,config)
        scores=[get(db,r,i,"score")["score"] for i in range(1,n+1)]
        if get(db,r,0,"complete")!={"mean":sum(scores)/n,"zeros":scores.count(0)}:
            raise ValueError("incorrect aggregate")
    return True


def results(db,plan):
    validate(db,plan)
    rows=list(records(db))
    stats=[]
    for arm,config in enumerate(plan["arms"]):
        key=digest(config)
        for level in ["all"]+LEVELS:
            subset=[row for row in rows if row["version"]==key and (level=="all" or row["difficulty"]==level)]
            stats.append(dict(arm=arm+1,version=key,level=level,**summarize(subset)))
        log("summary",stats[-6])
    for postfix,data in [("trials",rows),("scores",stats),("versions",plan["arms"])]:
        path=ROOT/(plan["name"]+"-"+postfix+".csv")
        if not path.exists():
            export(path,data)


def main(name,size):
    if name not in ("difficulty","external") or size not in (2,10):
        raise ValueError("unknown campaign")
    db=connect(ROOT/(name+".sqlite3"))
    plan=schedule(db,name,size)
    for r in range(1,51):
        if get(db,r,0,"complete"):
            continue
        config=config_for(plan,r)
        if get(db,r,0,"config") is None:
            save(db,r,0,"config",config)
        if get(db,r,0,"config")!=config:
            raise ValueError("config changed")
        n=len(config["cases"])
        log("starting",name,r,"arm",config["arm"]+1)
        for offset in range(0,n,5):
            group(db,r,config,range(offset+1,offset+6))
            log("checked",name,r,offset+5,"of",n)
        scores=[get(db,r,i,"score")["score"] for i in range(1,n+1)]
        save(db,r,0,"complete",dict(mean=sum(scores)/n,zeros=scores.count(0)))
        log("round complete",r,sum(scores)/n)
    results(db,plan)
    db.close()


if __name__=="__main__":
    main(sys.argv[1],int(sys.argv[2]))
