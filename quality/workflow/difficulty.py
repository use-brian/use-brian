"""Fresh matched panels. Only the request and enabled catalog reach the builder."""

LEVELS=["easy","medium","complicated","super complicated","expert"]
DOMAINS=[
    ("horticulture","nursery","transplant seedlings","check drip lines"),
    ("theater","rehearsal","fit the costumes","test the stage cues"),
    ("architecture","design review","revise elevations","price the windows"),
    ("museums","exhibition","mount prints","proof the captions"),
    ("cycling","race","mark the route","organize marshals"),
    ("brewing","brew day","weigh malt","label the kegs"),
    ("animation","storyboard","revise panel four","record scratch dialogue"),
    ("marine services","marina","coil lines","inspect life jackets"),
    ("textiles","weaving","source yarn","test the dye"),
    ("robotics","prototype","print brackets","calibrate motors"),
]
ALL=["page","office","projects","crm"]
LOOKUP={"page":("renderPage","pageId"),"office":("createOfficeArtifact","artifactId"),
        **{k:("create"+k.title(),k+"Id") for k in ("project","task","company","deal","contact")}}


def fixture(expected="",data=None,seeds=None,link=False,content=None,**checks):
    return dict(expect=expected.split(),input=data or {},seeds=seeds or [],link=link,
                nonempty=content or {},**checks)


def source(kind,title,text,**fields):
    action,key=LOOKUP[kind]
    data=dict(title=title,**fields)
    if kind in ("page","office"):
        data["text"]=text
        if kind=="office":
            data["family"]="document"
    else:
        data["notes"]=text
    return dict(action=action,key=key,data=data)


def difficulty_cases(index,size):
    sector,topic,a,b=DOMAINS[index]
    title=f"{topic.title()} plan"
    notes=[
        f"Approved {topic}. Next steps: 1. {a}. 2. {b}.",
        f"{topic} follow-ups\n- [ ] {a}\n- [ ] {b}\n- [x] close the meeting",
        f"We agreed to {a} and to {b} for {topic}. No other commitments.",
        f"{topic} checklist\n1) {a}\n2) {b}",
    ][index%4]
    quiet=f"{topic} completed. Nothing outstanding. No actions or follow-ups."
    titled=dict(title=title)
    rich=dict(title=title,text=notes)
    company=dict(title=title,domain="example.org")
    contact=dict(title=f"Alex {index}",email=f"staff{index}@example.org")
    task=dict(title=a,priority="high")
    deal=dict(title=title,amount="420",currencyCode="USD")
    office=dict(**rich,family="document")
    jobs=[]
    def add(apps,phrase,*tests,trigger="message"):
        active=apps.split()
        # Vary the number of plausible distractors while preserving availability.
        remaining=[p for p in ALL if p not in active]
        for j in range((index+len(jobs))%(len(remaining)+1)):
            active.append(remaining[(j+index)%len(remaining)])
        prefix=[f"{topic}: ",f"For {topic}, ",f"{topic} — ",f"{topic} / "][index%4]
        if trigger=="webhook":
            prefix+="webhook: "
        if trigger=="schedule":
            prefix+="each morning, per run: "
        jobs.append(dict(sector=sector,level=LEVELS[len(jobs)//10],trigger=trigger,
                         request=prefix+phrase,apps=active,tests=list(tests)))

    def read(kind,expected="",text=notes,attrs=None,**checks):
        return fixture(expected,seeds=[source(kind,title,text,**(attrs or {}))],**checks)

    def direct(apps,phrase,action,data):
        add(apps,phrase,fixture(action,data,match={action:data}),trigger="webhook" if (index+len(jobs))%3==0 else "message")

    # 1. A single write with structured inputs, or a read by its typed ID.
    direct("projects","new high priority task","createTask",task)
    direct("crm","save sales lead as contact with email","createContact",contact)
    direct("page","keep my titled notes on a Page","renderPage",rich)
    direct("projects","start a project for this title","createProject",titled)
    direct("crm","add this organization and domain","createCompany",company)
    direct("office","new Office doc from title, family and text","createOfficeArtifact",office)
    direct("crm","log the deal value and currency","createDeal",deal)
    add("projects","show task details",read("task",attrs={"priority":"high"}))
    add("office","read the attached Office file",read("office",must=["getOfficeArtifact"]))
    add("page","give me this Page as Markdown",read("page",must=["exportPage"]))

    # 2. A read followed by a transfer, rename, or summary.
    for kind,provider,label in [("project","projects","project"),("deal","crm","deal"),
                                ("task","projects","task"),("company","crm","company")]:
        add(provider+" page",f"{label} notes to Page, keep its name",
            read(kind,"renderPage",match={"renderPage":rich}))
    add("office page","Office file to Page, keep title and body",read("office","renderPage",match={"renderPage":rich}))
    add("crm projects","company name to new task title",read("company","createTask",match={"createTask":titled}))
    add("page projects","start a project named after this Page",read("page","createProject",match={"createProject":titled}))
    add("office","one-sentence recap of the document",read("office",must=["agent"]))
    add("crm projects","deal to same-titled project with its notes",
        read("deal","createProject",match={"createProject":dict(title=title,notes=notes)}))
    add("crm page","new Page and a same-named CRM opportunity",
        fixture("renderPage createDeal",rich,match={"renderPage":rich,"createDeal":titled}),trigger="webhook")

    # 3. A guard, variable-length list, extraction or parent link.
    add("projects crm","won deal? start a same-name project",
        read("deal","createProject",attrs={"stage":"won"},match={"createProject":titled}),
        read("deal",attrs={"stage":"lost"}))
    add("projects page","make a Page with task notes only for blocked work",
        read("task","renderPage",attrs={"status":"blocked"},content={"renderPage":["text"]}),
        read("task",attrs={"status":"done"}))
    add("projects","set this task to done",read("task","updateTask",attrs={"status":"todo"},
                                                 match={"updateTask":dict(status="done",version=2)}))
    add("crm","company then same-named contact under it",
        fixture("createCompany createContact",company,match={"createContact":titled}),trigger="webhook")
    add("projects","new project and same-name kickoff task inside it",
        fixture("createProject createTask",titled,link=True,match={"createTask":titled}))
    add("page office","make an Office document preserving this Page's title and body",
        read("page","createOfficeArtifact",match={"createOfficeArtifact":office}))
    for kind in ("page","office"):
        add(f"{kind} projects",f"turn {kind.title()} follow-ups into separate tasks",
            read(kind,"createTask createTask"),read(kind,"",quiet))
    for app,target,label in [("page","renderPage","Page"),("crm","createDeal","deal")]:
        seeds=[dict(action="createTask",data=dict(title=x)) for x in (a,b)]
        add("projects "+app,f"one {label} for every task, copy title",
            fixture(f"{target} {target}",seeds=seeds),fixture(),trigger="schedule")

    # 4. Multiple dependent writes with alternate paths.
    for kind in ("page","office"):
        add(f"{kind} projects",f"{kind.title()} actions? put them under a new project as tasks. None, skip all.",
            read(kind,"createProject createTask createTask",link=True),read(kind,"",quiet))
        add(f"{kind} projects crm",f"one task per {kind.title()} action, otherwise a new deal",
            read(kind,"createTask createTask"),read(kind,"createDeal",quiet))
    for extra,label in [("renderPage","Page"),("createDeal","new deal"),("createTask","follow-up task")]:
        add("projects crm page",f"won? project plus linked kickoff task. Other deals get a {label} instead",
            read("deal","createProject createTask",attrs={"stage":"won"},link=True),
            read("deal",extra,attrs={"stage":"qualified"}))
    add("crm page","new company and linked deal, then Page with their name",
        fixture("createCompany createDeal renderPage",company,match={"renderPage":titled}),trigger="webhook")
    add("projects page","blocked task? new project with a linked task. Else Page with original notes",
        read("task","createProject createTask",attrs={"status":"blocked"},link=True),
        read("task","renderPage",attrs={"status":"done"},content={"renderPage":["text"]}))
    add("office projects","from Office file, summary as project notes plus linked task per todo, even if no tasks",
        read("office","createProject createTask createTask",link=True,content={"createProject":["notes"]}),
        read("office","createProject",quiet,content={"createProject":["notes"]}))

    # 5. Reading, semantic extraction, linked fan-out and independent outcomes.
    for kind in ("page","office"):
        for success,side,failure,other in [
            ("renderPage","summary Page","createDeal","open a new deal"),
            ("createDeal","deal with source title","renderPage","make just a summary Page"),
            ("createOfficeArtifact","recap Office doc","createTask","create one review task"),
            ("createCompany createDeal","company with a linked deal","createOfficeArtifact","write a short Office doc"),
            ("renderPage createDeal","Page summary and a new deal","renderPage","only make the summary Page"),
        ]:
            content={}
            for action in ("renderPage","createOfficeArtifact"):
                if action in success:content[action]=["text"]
            add(" ".join(ALL),f"{kind.title()} follow-ups: group one task per item in a new project, add a {side}. If none, {other} instead.",
                read(kind,"createProject createTask createTask "+success,link=True,content=content,
                     match={"createDeal":titled} if "source title" in side else {}),
                read(kind,failure,quiet,content={failure:["text"]} if failure in ("renderPage","createOfficeArtifact") else {}))

    assert len(jobs)==50
    return [jobs[level*10+(index*2+j)%10] for level in range(5) for j in range(size)]
