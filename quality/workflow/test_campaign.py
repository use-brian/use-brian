import collections
import json
import unittest

from campaign import config_for, group
from cases import check
from difficulty import LEVELS, difficulty_cases
from run import connect,get


class CampaignCoverage(unittest.TestCase):
    def test_crossover(self):
        for size in [2,10]:
            panels=[difficulty_cases(i,size) for i in range(10)]
            plan=dict(arms=[{"system":str(i),"format":"compact"} for i in range(5)],
                      model="fixture",panels=panels,review="",contract="")
            seen=collections.defaultdict(set)
            for r in range(1,51):
                config=config_for(plan,r)
                self.assertEqual(collections.Counter(c["level"] for c in config["cases"]),{x:size for x in LEVELS})
                for case in config["cases"]:
                    seen[case["request"]].add(config["arm"])
            self.assertEqual(len(seen),50*size)
            self.assertTrue(all(len(arms)==5 for arms in seen.values()))

    def test_group_recovery(self):
        db=connect(":memory:")
        self.addCleanup(db.close)
        cases=difficulty_cases(0,10)[:5]
        config=dict(model="fake",cases=cases,system="test",format="full")
        response=dict(Calls=[dict(Usage={"TotalTokens":10})],Error="",Model="fake",
                      System="test",WallSeconds=1.1,Failed=False)
        ops=[]
        def reply(requests):
            ops.append([r["op"] for r in requests])
            answers=[]
            for item in requests:
                op=item["op"]
                result=dict(response)
                if op=="prepare":
                    idx=next(i for i,c in enumerate(cases) if item["requirement"]==c["request"])
                    if idx==2:
                        result.update(Error="invalid workflow draft",Reply="bad")
                    else:
                        draft=dict(action=cases[idx]["tests"][0]["expect"][0],trigger=cases[idx]["trigger"])
                        result.update(Reply=json.dumps(draft),Result=dict(workflow=draft))
                elif op=="run":
                    result.update(Result=item["input"],Calls=None)
                else:
                    result.update(Reply=json.dumps(dict(score=98,broken=False,category="none",feedback="good",advice="ok")))
                answers.append(result)
            return answers
        def interrupt(requests):
            if ops:raise KeyboardInterrupt()
            return reply(requests)
        slots=range(1,6)
        with self.assertRaises(KeyboardInterrupt):
            group(db,1,config,slots,interrupt)
        group(db,1,config,slots,reply)
        self.assertEqual([get(db,1,i,"score")["score"] for i in slots],[98,98,0,98,98])
        self.assertEqual(collections.Counter(k for batch in ops for k in batch),{"prepare":5,"run":4,"review":5})
        group(db,1,config,slots,lambda jobs:self.fail("duplicate requests"))

    def test_data_loss(self):
        c=difficulty_cases(0,10)[0]
        trace=dict(Result={"title":"wrong","priority":"high"},Error="")
        self.assertTrue(check(dict(action="createTask",trigger=c["trigger"]),c,c["tests"][0],trace))

    def test_infrastructure_failure_preserves_sibling_without_scoring(self):
        db=connect(":memory:")
        self.addCleanup(db.close)
        cases=difficulty_cases(0,10)[:2]
        config=dict(model="fake",cases=cases,system="test",format="full")
        def fail_one(requests):
            return [dict(Model="fake",WallSeconds=0.3,Failed=False,Error="storage unavailable",
                         Infrastructure=True),
                    dict(Model="fake",WallSeconds=0.5,Failed=False,Error="",Reply="saved")]
        with self.assertRaisesRegex(RuntimeError,"storage failure"):
            group(db,1,config,range(1,3),fail_one)
        self.assertIsNone(get(db,1,1,"prepare"))
        self.assertIsNone(get(db,1,1,"score"))
        self.assertEqual(get(db,1,2,"prepare")["Reply"],"saved")
        self.assertEqual(db.execute(
            "select count(*) from evidence where stage like 'infrastructure-%'").fetchone()[0],1)


class Acceptance(unittest.TestCase):
    def test_strict_gate(self):
        from acceptance import passing
        examples = [{"score": 99}] * 475 + [{"score": 0}] * 25
        self.assertFalse(passing(examples, 500)["target_met"])
        self.assertIsNone(passing(examples[:475], 500)["target_met"])
        examples[-1] = {"score": 1}
        self.assertTrue(passing(examples, 500)["target_met"])
        self.assertEqual(passing(examples, 500)["success_pct"], 95.2)

    def test_rank_by_success_before_mean_or_cost(self):
        from acceptance import ranking
        better = dict(arm=1, passed=476, mean=85, mean_tokens=100)
        worse = dict(arm=2, passed=475, mean=94, mean_tokens=10)
        self.assertLess(ranking(better), ranking(worse))

    def test_challengers_are_distinct_and_preserve_control(self):
        from challengers import challengers
        from report import digest
        control = dict(format="guided", system="test")
        versions = challengers(control)
        self.assertEqual(versions[0], control)
        self.assertEqual(len({digest(x) for x in versions}), 5)

class ExternalChecks(unittest.TestCase):
    def test_external_coverage(self):
        from external_cases import external_cases
        rows=[c for p in range(10) for c in external_cases(p,10)]
        self.assertEqual(len(set(x["request"] for x in rows)),500)
        self.assertEqual(collections.Counter(x["level"] for x in rows),{level:100 for level in LEVELS})
        for case in rows:
            self.assertIn("dispatch",case["apps"])
            self.assertEqual(len(case["apps"]),len(set(case["apps"])))
            for fixture in case["tests"]:
                if case["trigger"]=="schedule" and not fixture["seeds"]:
                    self.assertFalse(fixture["expect"])
                    continue
                self.assertTrue(any("Dispatch" in op for op in fixture.get("must",[])+fixture["expect"]))

    def test_external_receipts(self):
        from external_cases import external_cases
        case=external_cases(0,10)[0]
        trace=dict(Error="",Result=dict(steps=[dict(action="getDispatch",result={})]))
        self.assertIn("receipt",check(dict(trigger="message"),case,case["tests"][0],trace))


class MatchedQualification(unittest.TestCase):
    def test_schedule_is_exhaustive_and_balanced(self):
        from qualification import split
        from challengers import reliability_candidate
        from external_cases import external_cases
        panels=[generator(i,10) for generator in (difficulty_cases,external_cases) for i in range(10)]
        plan=dict(panels=panels,model="mock",review="",contract="",arms=[reliability_candidate()])
        for i,panel in enumerate(panels):
            cases=[]
            for r in range(5*i+1,5*i+6):
                cfg=split(plan,r)
                self.assertEqual(collections.Counter(x["level"] for x in cfg["cases"]),{k:2 for k in LEVELS})
                cases.extend(cfg["cases"])
            self.assertCountEqual(cases,panel)


class BrowserCoverage(unittest.TestCase):
    def test_browser_matrix(self):
        from browser_cases import browser_cases
        cases=[c for i in range(10) for c in browser_cases(i)]
        self.assertEqual(len({c["request"] for c in cases}),500)
        self.assertEqual(collections.Counter(x["level"] for x in cases),{k:100 for k in LEVELS})
        for case in cases:
            self.assertIn("browser",case["apps"])
            for fixture in case["tests"]:
                self.assertTrue(fixture["input"]["url"].startswith("https://demo.brian.invalid/"))
                self.assertTrue(check(dict(trigger=case["trigger"]),case,fixture,dict(Error="",Result=dict(steps=[dict(action="trim",result={})]))))
