"""Synthetic requests. Only request and enabled tool schemas go to the builder."""
from collections import Counter, defaultdict

SECTORS = [
    ("construction", "Harbor", "inspect beams", "order bolts"),
    ("retail", "Willow", "count stock", "reprint labels"),
    ("publishing", "Lantern", "edit preface", "proof chapters"),
    ("hospitality", "Summit", "book tables", "check linens"),
    ("logistics", "Granite", "weigh crates", "assign drivers"),
    ("education", "Orchid", "print workbooks", "reserve rooms"),
    ("energy", "Linden", "check meters", "log readings"),
    ("events", "Beacon", "test lights", "tune microphones"),
    ("manufacturing", "Falcon", "test samples", "check seals"),
    ("media", "Aurora", "record voiceover", "cut footage"),
]
LEVELS = ['easy']*2 + ['medium']*3 + ['complicated']*3 + ['super complicated']*2
ALL = "page office crm projects"


def panel(index):
    sector, name, a, b = SECTORS[index]
    notes = f"{name} launch is approved. Action items: 1. {a}. 2. {b}."
    quiet = f"{name} launch is finished. No follow-up work or action items."
    title = f"{name} brief"
    def fixture(actions, data=None, seed=None, *, link=False, nonempty=None):
        seeds, payload = [], dict(data or {})
        if seed:
            kind, content = seed
            if kind in ("page", "office"):
                body = dict(title=title, text=content)
                if kind == "office":
                    body["family"] = "document"
                seeds.append(dict(action="renderPage" if kind=="page" else "createOfficeArtifact",
                                  data=body, key="pageId" if kind=="page" else "artifactId"))
            elif kind in ("deal", "task", "project", "company"):
                body = dict(title=title, notes=notes, **content)
                seeds.append(dict(action="create"+kind.title(), data=body, key=kind+"Id"))
            elif kind == "list":
                for task in (a, b) if content else ():
                    seeds.append(dict(action="createTask", data={"title": task}))
        return dict(input=payload, seeds=seeds, expect=actions.split(), link=link,
                    nonempty=nonempty or {})
    def job(apps, request, *tests, trigger="message"):
        return dict(sector=sector, apps=apps.split(), request=request, tests=tests, trigger=trigger)
    def read(kind, writes, value=notes, **kw):
        return fixture(writes, seed=(kind, value), **kw)
    def convert(src, dst, request):
        return job(src+" "+dst, request, read(src, "renderPage" if dst=="page" else "createOfficeArtifact",
            nonempty={"renderPage" if dst=="page" else "createOfficeArtifact":["text"]}))
    def tasks(src, request, apps=None, extra="", otherwise="", neg=True):
        test = [read(src, "createProject createTask createTask "+extra, link=True)]
        if neg:
            test.append(read(src, otherwise, quiet))
        return job(apps or src+" projects",request,*test)
    def deal(request, extra="", other="", apps="crm projects"):
        return job(apps, request, read("deal","createProject "+extra,{"stage":"won"}),
                   read("deal",other,{"stage":"lost"}))
    def batch(request, apps="projects page", target="renderPage", empty=""):
        return job(apps,request,read("list",target+" "+target,True),read("list",empty,False),trigger="schedule")
    def one(app, request, target, data, trigger="message"):
        return job(app,request,fixture(target,data),trigger=trigger)
    text = dict(text=notes)
    rich = dict(title=title, text=notes)
    office = dict(**rich,family="document")
    lead = dict(title=name,domain="example.org")
    samples = [
        [
            one("projects","new task from title","createTask",dict(title=a)),
            one("crm","company signup webhook, save it","createCompany",lead,"webhook"),
            job("page","summarize this site Page",read("page","")),
            convert("office","page","Office report to Page, same text and title"),
            one("page projects","Webhook: create a Page then a task with its title","renderPage createTask",rich,"webhook"),
            deal("won deal? start a project. otherwise skip"),
            batch("nightly, one Page per task, use its title"),
            convert("page","office","make this Page an Office doc"),
            tasks("page","Page todos to new project with tasks. No todos? skip.",ALL),
            tasks("office","From Office minutes, if actions exist create a project and linked tasks plus a Page summary. Otherwise just a Page.",ALL,"renderPage","renderPage"),
        ],
        [
            one("page","save titled notes as Page","renderPage",rich),
            one("office","office file from title, family and text","createOfficeArtifact",office),
            job("projects crm","brief me on this task",read("task","",{})),
            job("crm page","deal notes into a Page with same title",read("deal","renderPage",{},nonempty={"renderPage":["text"]})),
            one("projects crm","webhook company then matching project","createCompany createProject",lead,"webhook"),
            batch("cron: copy task titles into CRM companies","projects crm","createCompany"),
            deal("Project + kickoff task if deal won, else follow-up task","createTask","createTask"),
            job("office projects crm","Office action items into individual tasks",read("office","createTask createTask"),read("office","",quiet)),
            tasks("office","Office stock notes: new project with its tasks only if work exists.",ALL),
            deal("Won deals get project, linked task and a Page. Otherwise archive notes on a new Page.","createTask renderPage","renderPage",ALL),
        ],
        [
            one("crm","save new contact","createContact",dict(title=name,email="hello@example.org")),
            one("projects page","open project using title","createProject",dict(title=title)),
            convert("office","page","turn manuscript doc into a Page"),
            job("page office","Page as Markdown",read("page","")),
            one("projects","text webhook to one concise task","createTask",text,"webhook"),
            deal("deal won -> project + linked task, else no changes","createTask"),
            job("page crm","Page mentions companies: one CRM company per name",read("page","createCompany createCompany","Publishers: Maple Press and Blue Books."),read("page","","No publishers.")),
            batch("every morning create a project per task using its title","projects","createProject"),
            tasks("page","Editorial Page to new project and linked tasks if actionable. Else make an Office document.",ALL,"","createOfficeArtifact"),
            tasks("office","When Office has work, make project, tasks under it and a CRM deal. Else nothing.",ALL,"createDeal"),
        ],
        [
            one("projects office","webhook: task please","createTask",dict(title=title),"webhook"),
            one("page","new Page","renderPage",rich),
            job("office","summarise the Office handover",read("office","")),
            job("projects page","project notes to Page",read("project","renderPage",{},nonempty={"renderPage":["text"]})),
            one("crm","new company and linked deal, same name","createCompany createDeal",lead),
            batch("nightly Office doc for each task","projects office","createOfficeArtifact"),
            convert("page","office","Page into a slide deck"),
            deal("If we won, open project, if not save deal summary as Page","","renderPage","page crm projects"),
            tasks("page","Page work items? group as tasks in one new project and create a Page brief if any.",ALL,"renderPage"),
            tasks("office","From meeting doc, project with tasks when needed. Otherwise save Page recap.",ALL,"","renderPage"),
        ],
        [
            one("crm","incoming webhook deal","createDeal",dict(title=title,stage="qualified"),"webhook"),
            one("page","put notes on a Page","renderPage",rich),
            job("office","download this document",read("office","")),
            job("crm projects","company to same-name task",read("company","createTask",{})),
            one("page crm","titled webhook notes: make a Page and same-name deal","renderPage createDeal",rich,"webhook"),
            batch("nightly one CRM opportunity per task","projects crm","createDeal"),
            job("projects page","task blocked? create Page about it. else skip",read("task","renderPage",{"status":"blocked"}),read("task","",{"status":"done"})),
            job("office projects page","extract each shipment action as task",read("office","createTask createTask"),read("office","",quiet)),
            deal("If deal won create project and two linked tasks from its notes, else Page of notes.","createTask createTask","renderPage",ALL),
            tasks("page","Shipping Page with todos? new project + linked tasks, and send recap to an Office doc. Empty means skip everything.",ALL,"createOfficeArtifact"),
        ]
    ]
    if index < 5:
        jobs=samples[index]
    else:
        # Blind evaluation uses new wording and combinations, never for mutation.
        k=index-5
        jobs=[
            one("office crm","capture lead contact from name (title) and phone","createContact",dict(title=name,phone="12345678")),
            one("projects page","webhook project intake","createProject",dict(title=title),"webhook"),
            job("crm office","explain this opportunity",read("deal","",{"stage":"proposal"})),
            job("page projects","task notes on a new Page, keep title",read("task","renderPage",{},nonempty={"renderPage":["text"]})),
            one("crm projects","new company, then same-name contact under it","createCompany createContact",lead),
            batch("cron: task list to separate same-title Pages","projects page crm"),
            job("office projects","Office minutes into standalone to-dos, ignore nonactions",read("office","createTask createTask"),read("office","",quiet)),
            deal("Turn wins into projects, other deals into tasks","","createTask","crm projects page"),
            tasks("page","If Page has next steps start a project with one linked task per step, else make a recap Page",ALL,"","renderPage"),
            tasks("office","If doc has todos: one project with its tasks and a deal titled after the doc, else only a summary Page",ALL,"createDeal","renderPage"),
        ]
        # Vary the held-out operations themselves, not just fixture contents.
        for pos in range(k):
            jobs[pos+2]=[
                convert("page","office","Page to Office document please"),
                job("page office crm","company overview on Page using notes",read("company","renderPage",{},nonempty={"renderPage":["text"]})),
                one("page projects","titled note -> Page and same-titled new project","renderPage createProject",rich),
                batch("cron: make a new deal for every task","crm projects page","createDeal")
            ][pos]
        if k==1:
            jobs[0]=one("projects", "put this inspection on the backlog", "createTask", dict(title=title))
            jobs[1]=one("crm page", "inbound company webhook", "createCompany",lead,"webhook")
            jobs[6]=job("projects page","Separate tasks for work listed on this Page",
                        read("page","createTask createTask"),read("page","",quiet))
            jobs[8]=deal("Win? create a project, linked task, and a Page from notes. Else a follow-up task.",
                         "createTask renderPage","createTask",ALL)
            jobs[9]=tasks("page","Turn Page checklist into a project and linked tasks plus an Office brief. If empty, just the brief.",ALL,"createOfficeArtifact","createOfficeArtifact")
        elif k==2:
            jobs[0]=one("office","save this event doc", "createOfficeArtifact",office)
            jobs[1]=one("page projects","webhook notes to a Page","renderPage",rich,"webhook")
            jobs[7]=job("projects crm","Blocked task? create a deal bearing its name, otherwise nothing",
                        read("task","createDeal",{"status":"blocked"}),read("task","",{"status":"todo"}))
            jobs[8]=tasks("office","Create project with linked tasks if Office checklist isn't empty. Include recap on a Page.",ALL,"renderPage")
            jobs[9]=deal("If deal won: linked project tasks from notes and an Office doc. Else a Page.",
                         "createTask createTask createOfficeArtifact","renderPage",ALL)
        elif k==3:
            jobs[0]=one("crm","new sales opportunity from title","createDeal",dict(title=title))
            jobs[1]=one("projects","warehouse task webhook","createTask",dict(title=a),"webhook")
            jobs[5]=batch("nightly: task titles to separate projects","projects crm","createProject")
            jobs[6]=job("crm page","From this Page, save each listed contact by name",
                        read("page","createContact createContact","Contacts: Taylor Reed, Robin Green."),read("page","","Nobody listed."))
            jobs[8]=tasks("page","Create a project, linked tasks and matching deal for a nonempty Page checklist",ALL,"createDeal")
            jobs[9]=tasks("office","Convert doc to Page. If actionable add project and its tasks, else deal.",ALL,"renderPage","renderPage createDeal")
        elif k==4:
            jobs[0]=one("page projects","store the script as Page","renderPage",rich)
            jobs[1]=one("office crm","document intake webhook","createOfficeArtifact",office,"webhook")
            jobs[6]=job("projects office","Done task to Office doc, unfinished task to a new project",
                        read("task","createOfficeArtifact",{"status":"done"}),read("task","createProject",{"status":"todo"}))
            jobs[7]=deal("Save a project and a Page for wins only","renderPage","","projects crm page")
            jobs[8]=tasks("office","Office follow-ups to linked tasks in a new project. If none, just open a deal.",ALL,"","createDeal")
            jobs[9]=tasks("page","If script Page needs work, group tasks in a new project and save an Office doc. Else save a CRM deal and Page recap.",ALL,"createOfficeArtifact","createDeal renderPage")
        for j in jobs:
            j["request"]=sector+" — "+j["request"]
    for i,j in enumerate(jobs):
        j["level"]=LEVELS[i]
    return jobs


def check(draft, case, fixture, runtime):
    if runtime["Error"]:
        return runtime["Error"]
    if draft["trigger"]!=case["trigger"]:
        return "incorrect trigger"
    result=runtime["Result"]
    if not isinstance(result,dict):
        return "missing result"
    steps=result.get("steps") or [dict(action=draft.get("action"),result=result)]
    reads={"dealId":{"getDeal"}, "taskId":{"getTask"}, "projectId":{"getProject"},
           "companyId":{"getCompany"}, "pageId":{"getCurrentPage","exportPage"},
           "artifactId":{"getOfficeArtifact","exportOfficeArtifact"}}
    actions={s["action"] for s in steps if not s.get("skipped")}
    for seed in fixture["seeds"]:
        key=seed.get("key")
        if key in reads and not actions.intersection(reads[key]):
            return "missing source read for "+key
    if case["trigger"]=="schedule" and "listTasks" not in actions:
        return "missing task list"
    for required in fixture.get("must",[]):
        if required not in actions:
            return "missing required action "+required
    if fixture.get("must_agent") and "agent" not in actions:
        return "missing semantic transformation"
    writes=defaultdict(list)
    for step in steps:
        if step.get("skipped"):
            continue
        action=step["action"]
        if "dispatch" in case.get("apps",[]) and "Dispatch" in action:
            output=step.get("result") or {}
            receipts=output["items"] if "count" in output and "items" in output else [output]
            if any(row.get("receipt") != "simulation/"+action for row in receipts):
                return "missing Dispatch MCP receipt"
        if action.startswith(("create","update","revise","patch","render","restore","change","count")):
            output=step["result"]
            writes[action].extend(output["items"] if "count" in output and "items" in output else [output])
    actual=Counter({k:len(v) for k,v in writes.items() if v})
    if actual!=Counter(fixture["expect"]):
        return f'expected writes {fixture["expect"]}, got {dict(actual)}'
    if case["trigger"]=="schedule" and "title" in case["request"]:
        originals=sorted(seed["data"]["title"] for seed in fixture["seeds"])
        saved=sorted(row["title"] for group in writes.values() for row in group)
        if saved!=originals:
            return "lost task titles"
    if len(writes["createTask"])>1 and len({row["title"] for row in writes["createTask"]})!=len(writes["createTask"]):
        return "duplicate tasks"
    for action,expected in fixture.get("match",{}).items():
        for field,value in expected.items():
            if not writes[action] or any(row.get(field)!=value for row in writes[action]):
                return f"{action} failed to preserve or set {field}"
    for action,fields in fixture["nonempty"].items():
        if any(not row.get(f) for row in writes[action] for f in fields):
            return f"empty {action} content"
    if writes["createProject"] and writes["createTask"] and (fixture["link"] or "linked" in case["request"]):
        if any(t.get("projectId")!=writes["createProject"][0]["projectId"] for t in writes["createTask"]):
            return "unlinked task"
    for action,titles in fixture.get("titles",{}).items():
        if sorted(x.get("title","") for x in writes[action])!=sorted(titles):
            return "incorrect child titles for "+action
    if writes["createDispatchBatch"] and writes["createDispatchItem"]:
        parent=writes["createDispatchBatch"][0].get("batchId")
        if not parent or any(x.get("batchId")!=parent for x in writes["createDispatchItem"]):
            return "unlinked Dispatch item"
    if "browser" in fixture:
        expected=fixture["browser"]
        web=[s["result"] for s in steps if not s.get("skipped") and s["action"].startswith("browser")]
        if not web or web[0].get("url")!=expected["url"] or web[0].get("title")!=expected["title"]:
            return "missing rendered website"
        if [x.get("title") for x in web[0].get("items",[])]!=expected["labels"]:
            return "rendered list mismatch"
        if expected["destination"] and not any(x.get("url")==expected["destination"] for x in web):
            return "link traversal did not reach destination"
        if fixture.get("tabs") and (len({x.get("tabId") for x in web if x.get("tabId")})<2 or
                                    web[0].get("tabId")!=web[-1].get("tabId")):
            return "did not switch back to original tab"
        if fixture.get("copy"):
            saved=writes[fixture["copy"]]
            if not saved or not web[0].get("text") or saved[0].get("text")!=web[0]["text"]:
                return "visible website text was not copied"
    if writes["createCompany"]:
        for row in writes["createContact"]+writes["createDeal"]:
            if row.get("companyId")!=writes["createCompany"][0]["companyId"]:
                return "unlinked CRM record"
    return ""
