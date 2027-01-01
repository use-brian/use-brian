import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import cases
import evolve
import report
import run


class CampaignTest(unittest.TestCase):
    def test_panels(self):
        seen=set()
        for panel in range(10):
            jobs=cases.panel(panel)
            self.assertEqual(len(jobs),10)
            self.assertEqual([j["level"] for j in jobs],cases.LEVELS)
            for job in jobs:
                self.assertTrue(job["tests"])
                self.assertTrue(set(job["apps"])<=set(cases.ALL.split()))
                seen.add(job["request"])
        self.assertEqual(len(seen),100)
        self.assertEqual(len({frozenset(j["apps"]) for i in range(10) for j in cases.panel(i)}),15)

    def test_broken_links_and_branches(self):
        c=cases.panel(0)[8]
        trace={"Error":"","Result":{"steps":[
            dict(action="getCurrentPage",result={}),
            dict(action="createProject",result={"projectId":"right"}),
            dict(action="createTask",result={"items":[{"projectId":"right","title":"A"},{"projectId":"wrong","title":"B"}],"count":2})]}}
        d={"trigger":"message"}
        self.assertEqual(cases.check(d,c,c["tests"][0],trace),"unlinked task")
        self.assertIn("expected writes",cases.check(d,c,c["tests"][1],trace))
        trace["Result"]["steps"][2]["result"]["items"][1]["projectId"]="right"
        self.assertFalse(cases.check(d,c,c["tests"][0],trace))

    def test_recovery_preserves_draft_and_zero_overrides(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ,LAB_MODEL="fixture"):
            p=Path(root)/"test.db"
            db=run.connect(p)
            config=dict(system="test",format="full")
            case=cases.panel(0)[0]
            draft=dict(Reply="{}",Model="fixture",Failed=False,System="test",Error="invalid plan",
                       Calls=[dict(Usage={"TotalTokens":35})])
            answer=dict(draft,Reply=json.dumps(dict(score=100,broken=False,category="none",feedback="ok",advice="ok")))
            with patch.object(run,"rpc",side_effect=[draft,KeyboardInterrupt()]):
                with self.assertRaises(KeyboardInterrupt):
                    run.trial(db,1,1,config,case)
            db.close()
            db=run.connect(p)
            with patch.object(run,"rpc",return_value=answer) as call:
                run.trial(db,1,1,config,case)
                run.trial(db,1,1,config,case)
                self.assertEqual(call.call_count,1)
                self.assertEqual(call.call_args.kwargs["op"],"review")
            saved=run.get(db,1,1,"score")
            self.assertEqual(saved["score"],0)
            self.assertIsNone(saved["tokens_per_point"])
            self.assertEqual(saved["prepare"]["tokens"],35)
            with self.assertRaises(sqlite3.IntegrityError):
                run.save(db,1,1,"score",{})
            db.close()

    def test_selection_and_frozen_panels(self):
        data={}
        def get(_,r,i,k):
            return data[r,i,k]
        for r in range(1,51):
            data[r,0,"config"]=dict(format="full",system="base") if r==1 else evolve.choose(None,r,get)
            for i in range(1,11):
                data[r,i,"score"]=dict(score=85 if r%2 else 88,prepare={"tokens":100},
                                         review={"category":"branch" if i<5 else "mapping"})
        self.assertIn("mapping",data[6,0,"config"]["reason"])
        self.assertEqual(data[41,0,"config"]["system"],"base")
        self.assertEqual(data[42,0,"config"]["system"],data[40,0,"config"]["system"])
        self.assertEqual(len({data[r,0,"config"]["system"] for r in range(41,51)}),2)
        self.assertGreaterEqual(len({report.digest(data[r,0,"config"]) for r in range(1,41)}),20)

    def test_reporting(self):
        result=report.summarize([dict(score=0,prepare_tokens=50,prepare_seconds=1),
                                 dict(score=100,prepare_tokens=100,prepare_seconds=2)])
        self.assertEqual(result["tokens_per_point"],1.5)
        self.assertEqual(result["broken"],1)
        self.assertIsNone(run.stats([dict(Calls=[dict(Usage={"TotalTokens":0})],wall_seconds=1)])["tokens"])
