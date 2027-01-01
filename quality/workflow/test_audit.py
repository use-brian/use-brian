"""Regression tests for partial campaign recovery. No provider is connected."""
import json
import os
import unittest
from unittest.mock import patch

import cases
import evolve
import report
import run


class AuditTest(unittest.TestCase):
    def setUp(self):
        self.db=run.connect(":memory:")
        self.addCleanup(self.db.close)
        env=patch.dict(os.environ,LAB_MODEL="fixture")
        env.start()
        self.addCleanup(env.stop)
        self.case=cases.panel(0)[0]
        self.config=dict(system="example",model="fixture",format="full",cases=[self.case])
        self.response=dict(Model="fixture",System="example",Failed=False,Error="",
                           Calls=[dict(Usage={"TotalTokens":17})])
        self.good=json.dumps(dict(score=95,broken=False,feedback="ok",category="efficiency",advice="test"))

    def test_reviewer_can_recover_after_three_invalid_responses(self):
        with patch.object(run,"rpc",return_value=dict(self.response,Reply="bad")):
            with self.assertRaisesRegex(RuntimeError,"verdict"):
                run.review(self.db,1,1,{})
        with patch.object(run,"rpc",return_value=dict(self.response,Reply=self.good)) as rpc:
            for _ in range(2):
                self.assertEqual(run.review(self.db,1,1,{})["score"],95)
            self.assertEqual(rpc.call_count,1)
        self.assertEqual(len(run.review_history(self.db,1,1)),4)

    def test_audit_replays_an_incorrect_write(self):
        draft={"name":"bad","action":"createProject","trigger":"message"}
        responses=[dict(self.response,Result={"workflow":draft},Reply=json.dumps(draft)),
                   dict(self.response,Result={"title":"incorrect project"},Calls=None),
                   dict(self.response,Reply=self.good)]
        with patch.object(run,"rpc",side_effect=responses):
            run.trial(self.db,1,1,self.config,self.case)
        report.audit_trial(self.db,1,1,self.config)
        score=run.get(self.db,1,1,"score")
        self.assertEqual(score["score"],0)
        score.update(score=95,issues=[])
        self.db.execute("update evidence set data=? where stage='score'",(json.dumps(score),))
        with self.assertRaisesRegex(ValueError,"inconsistent"):
            report.audit_trial(self.db,1,1,self.config)

    def test_distinct_finalist_even_when_baseline_always_wins(self):
        def get(_,r,i,key):
            if key=="config":
                return {"system":"baseline" if r%2 else str(r),"format":"full"}
            return {"score":100 if r%2 else 98 if r==8 else 90,"prepare":{"tokens":10}}
        self.assertEqual(evolve.finalist(None,get),8)
        self.assertEqual(evolve.choose(None,42,get)["system"],"8")


class MCPAudit(unittest.TestCase):
    def test_builder_requires_matching_calls(self):
        workflow=dict(name="sample", trigger="message", actions=["uppercase"])
        trace=[dict(tool="discover"),dict(tool="begin",args=dict(name="sample")),
               dict(tool="add_action",args=dict(action="trim")),
               dict(tool="validate",failure="invalid"),
               dict(tool="add_action",args=dict(action="uppercase",replace=1)),
               dict(tool="validate",valid=True)]
        result=dict(Decisions=["first","retry"],Calls=[{},{}],BuilderTrace=trace,
                    Reply=json.dumps(workflow),Result=dict(workflow=workflow),Error="")
        report.audit_builder_calls(result)
        for change in [dict(BuilderTrace=trace[1:]),dict(BuilderTrace=trace[:-1]),
                       dict(BuilderTrace=trace[:4]+trace[-1:]),dict(Calls=[{}]),dict(Reply="{}")]:
            with self.assertRaises(ValueError):
                report.audit_builder_calls(dict(result,**change))
