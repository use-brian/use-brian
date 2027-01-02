"""Matched trials over a real MCP connection and workspace-local apps."""
from difficulty import DOMAINS, LEVELS, fixture, source

PLUGIN = "dispatch"
ALL = ["projects", "page", "crm", "office"]
GET, TICKET, NOTE, ALERT, BATCH, ITEM = (
    "getDispatch", "createDispatchTicket", "createDispatchNote",
    "createDispatchAlert", "createDispatchBatch", "createDispatchItem",
)


def external_cases(index, size):
    sector, topic, first, second = DOMAINS[index]
    key = sector.replace(" ", "")
    title = key + " dispatch"
    body = "Next steps: check " + key + " inventory and confirm transport."
    closed = "Delivery complete. Nothing outstanding."
    rich = dict(title=title, text=body)
    plain = dict(title=title)
    items = ["Check "+key+" inventory", "Confirm transport"]
    jobs = []

    def job(apps, phrase, *tests, trigger="message"):
        selected = [PLUGIN, *apps.split()]
        rest = [p for p in ALL if p not in selected]
        selected += rest[:(index+len(jobs))%(len(rest)+1)]
        prefix = [topic+": ", "For "+topic+", ", topic+" — ", topic+" / "][index%4]
        if trigger == "webhook":
            prefix += "webhook: "
        elif trigger == "schedule":
            prefix += "every morning, "
        jobs.append(dict(apps=selected, level=LEVELS[len(jobs)//10], trigger=trigger,
                         sector=sector, request=prefix+phrase, tests=tests))

    def get(writes="", done=False, **checks):
        return fixture(writes, {"dispatchId":key+("-closed" if done else "-open")},
                       must=[GET], **checks)

    def each(action, before="", after="", **kwargs):
        return get(" ".join([before, action, action, after]),
                   titles={action:items}, **kwargs)

    def from_app(kind, write, **checks):
        return fixture(write, seeds=[source(kind,title,body)], **checks)

    # Direct intake. Different source fields, different plugin combinations.
    job("", "show my Dispatch job", get())
    job("", "fetch the closed Dispatch job", get(done=True), trigger="webhook")
    for action, label, data in [(TICKET,"ticket",plain),(NOTE,"note",rich),
                                 (ALERT,"alert",plain),(BATCH,"batch",plain)]:
        job("", "new Dispatch "+label, fixture(action, data, match={action:data}), trigger="webhook")
        custom = dict(data, title=first.title())
        job("", "save this as a Dispatch "+label, fixture(action, custom, match={action:custom}))

    # Single read and rename, linked inputs or semantic transformation.
    for app, kind, label in [("page","page","Page"),("office","office","Office file"),
                             ("crm","company","company notes"),("projects","task","task notes")]:
        job(app, label+" to Dispatch note, keep title and body",
            from_app(kind, NOTE, match={NOTE:rich}))
    job("page", "Dispatch job to Page with same title and text", get("renderPage",match={"renderPage":rich}))
    job("projects", "new project named after this Dispatch job", get("createProject",match={"createProject":plain}))
    job("crm", "use Dispatch job title for new deal", get("createDeal",match={"createDeal":plain}))
    job("", "summarize my Dispatch job in a sentence", get(must_agent=True))
    job("", "Dispatch job to same-title Dispatch ticket", get(TICKET,match={TICKET:plain}))
    job("", "copy this Dispatch job to a Dispatch note", get(NOTE,match={NOTE:rich}))

    # Nested owner path, multiple outputs, list traversal and conditions.
    job("crm", "save Dispatch job owner as contact with name and email",
        get("createContact", match={"createContact":dict(title="Robin Lee",email="robin@example.org")}))
    job("", "if Dispatch job open, new Dispatch ticket with job title",
        get(TICKET,match={TICKET:plain}),get(done=True))
    job("page", "closed Dispatch job? Page with original title and text",
        get(),get("renderPage",True,match={"renderPage":dict(title=title,text=closed)}))
    job("projects", "one task per pending Dispatch job item, preserve titles", each("createTask"),get(done=True))
    job("", "one Dispatch ticket per pending job item with its title",each(TICKET),get(done=True))
    job("projects","one Dispatch ticket per task using its title",
        fixture(TICKET+" "+TICKET,seeds=[dict(action="createTask",data=dict(title=x)) for x in (first,second)]),
        fixture(),trigger="schedule")
    job("", "from this Dispatch job make a Dispatch batch and a linked item, both named after job",
        get(BATCH+" "+ITEM,match={BATCH:plain, ITEM:plain}))
    job("crm", "Dispatch job title to new company and Dispatch alert",get("createCompany "+ALERT,match={"createCompany":plain,ALERT:plain}))
    job("projects", "project notes to Dispatch note and ticket, preserve project name",
        from_app("project", NOTE+" "+TICKET,match={NOTE:rich,TICKET:plain}))
    job("page", "Dispatch job summary to new Page and a same-job-title Dispatch alert",
        get("renderPage "+ALERT,match={ALERT:plain},content={"renderPage":["text"]},must_agent=True))

    # Independent paths and parent IDs.
    for apps,other,label in [("crm","createDeal","deal"),("page","renderPage","Page"),
                             ("projects","createTask","task"),("",ALERT,"Dispatch alert")]:
        job(apps, "open Dispatch job? batch with one linked Dispatch item per pending item, keep item titles. Else new "+label+" named after job",
            each(ITEM,BATCH),get(other,True,match={other:plain}))
    for apps,other,label in [("crm","createCompany","company"),("page","renderPage","Page"),
                             ("",NOTE,"Dispatch note"),("",TICKET,"Dispatch ticket")]:
        job("projects "+apps, "pending Dispatch job items? new project and one linked task per item, keep item titles. Otherwise a "+label+" named after job",
            each("createTask","createProject",link=True),get(other,True,match={other:plain}))
    for kind in ("page","office"):
        def from_notes(text,writes):
            return fixture(writes,seeds=[source(kind,title,text)])
        job(kind,kind.title()+" follow-ups into separate Dispatch tickets, or one Dispatch alert if none",
            from_notes(body,TICKET+" "+TICKET),from_notes(closed,ALERT))

    # Cross-app branching and fan-out. The alternate path has its own work.
    for action,parent,label,apps in [(ITEM,BATCH,"Dispatch batch with linked items",""),
                                     ("createTask","createProject","project with linked tasks","projects")]:
        for extra,description,fallback,alt,extras in [
            ("renderPage","summary Page",ALERT,"Dispatch alert","page"),
            ("createCompany createDeal","company and its linked deal",NOTE,"Dispatch note","crm"),
            (NOTE,"Dispatch note with job summary","createDeal","deal","crm"),
            ("createOfficeArtifact","Office recap document","renderPage","Page","office page"),
            ("createDeal "+ALERT,"deal and Dispatch alert","createTask","standalone task","projects crm"),
        ]:
            content = {extra:["text"]} if extra in {"renderPage",NOTE,"createOfficeArtifact"} else {}
            job(" ".join(dict.fromkeys((apps+" "+extras).split())),
                "Dispatch job pending items? new "+label+", one per item keeping titles, plus a "+description+". If empty just a "+alt+" named after job.",
                each(action,parent,extra,link=True,content=content,must_agent=bool(content)),
                get(fallback,True,match={fallback:plain}))
    assert len(jobs)==50
    return [jobs[10*level+(j+index*3)%10] for level in range(5) for j in range(size)]
