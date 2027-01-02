"""Synthetic, network-independent browser exercises at five difficulty levels."""
from difficulty import fixture, LEVELS, DOMAINS


def browser_cases(index):
    sector,topic,_,_=DOMAINS[index]
    key=sector.replace(" ","")
    title=key+" bulletin"
    original=dict(title=title)
    linked=dict(title=key+" details")
    origin="https://demo.brian.invalid/"+key+"/"
    labels=["Check "+key+" supplies","Confirm timetable"]
    jobs=[]

    def view(writes="", empty=False, must="", details=False, **checks):
        url=origin+("closed" if empty else "open")
        return fixture(writes,dict(url=url),must=must.split(),browser={
            "url":url,"title":title,"labels":[] if empty else labels,
            "destination":origin+"details" if details else "",
        },**checks)

    def add(apps,phrase,*tests):
        active=["browser",*apps.split()]
        extra=[x for x in ["office","page","projects","crm","dispatch"] if x not in active]
        active+=extra[:(index+len(jobs))%(len(extra)+1)]
        prefix=[topic+": ","For "+topic+", ",topic+" — ",topic+" / "][index%4]
        trigger="webhook" if (index+len(jobs))%4==0 else "message"
        if trigger=="webhook":prefix+="webhook: "
        jobs.append(dict(request=prefix+phrase,sector=sector,trigger=trigger,level=LEVELS[len(jobs)//10],apps=active,tests=list(tests)))

    def fan(action,parent="",extra="",**checks):
        return view(" ".join([parent,action,action,extra]),titles={action:labels},**checks)

    # Direct reads, tab lifecycle and active-page observations.
    add("", "read the rendered website at this URL",view())
    add("", "open the URL in a new tab",view(must="browserOpenTab"))
    add("", "navigate to the website, then refresh the accessibility snapshot",view(must="browserNavigate browserSnapshot"))
    add("", "open this URL and list browser tabs",view(must="browserListTabs"))
    add("", "open a new browser tab at the URL and close it",view(must="browserOpenTab browserCloseTab"))
    add("", "visit site then get current browser URL",view(must="browserCurrentUrl"))
    add("", "read this website's list items",view(),view(empty=True))
    add("", "open URL then discard the browser task",view(must="browserDiscardTask"))
    add("", "open website and list attempted browser downloads",view(must="browserDownloads"))
    add("", "load URL and click the first link",view(must="browserClick",details=True))

    # Transfers from website into several unrelated apps.
    for app,action,noun in [
        ("projects","createTask","task"),("projects","createProject","project"),
        ("crm","createCompany","company"),("crm","createDeal","deal"),
        ("dispatch","createDispatchTicket","Dispatch ticket"),
        ("dispatch","createDispatchAlert","Dispatch alert"),
        ("dispatch","createDispatchBatch","Dispatch batch")]:
        add(app,"website title at URL to new "+noun+" title",view(action,match={action:original}))
    add("page","save the website at this URL as Page with original title and text",view("renderPage",match={"renderPage":original},copy="renderPage"))
    add("dispatch","website to Dispatch note keeping title and visible text",view("createDispatchNote",match={"createDispatchNote":original},copy="createDispatchNote"))
    add("", "summarize rendered website at URL in one sentence",view(must="agent"))

    # Link traversal, nested fields, tabs and repeated writes.
    for app,action,noun in [("projects","createTask","task"),("crm","createDeal","deal"),("page","renderPage","Page"),("dispatch","createDispatchTicket","Dispatch ticket")]:
        add(app,"one "+noun+" per visible website list item, copy item titles",fan(action),view(empty=True))
    for app,action,noun in [("crm","createCompany","company"),("projects","createProject","project"),("page","renderPage","Page")]:
        add(app,"click website's first link then use destination title as new "+noun+" title",
            view(action,must="browserClick",details=True,match={action:linked}))
    add("", "open URL, open first link in a second tab and switch back to original",
        view(must="browserOpenTab browserSwitchTab",tabs=True))
    add("office","render the website at this URL into a new Office document preserving title and text",
        view("createOfficeArtifact",match={"createOfficeArtifact":dict(**original,family="document")},copy="createOfficeArtifact"))
    add("crm","read this website and make a company with linked deal using its title for both",
        view("createCompany createDeal",match={"createCompany":original,"createDeal":original}))

    # Branched fan-out and empty paths.
    alternatives=[("crm","createDeal","deal"),("page","renderPage","Page"),("dispatch","createDispatchAlert","Dispatch alert"),
                  ("crm","createCompany","company"),("dispatch","createDispatchTicket","Dispatch ticket")]
    for app,parent,child,noun in [("projects","createProject","createTask","project with linked tasks"),
                                  ("dispatch","createDispatchBatch","createDispatchItem","Dispatch batch with linked items")]:
        for other,action,label in alternatives:
            add(" ".join(dict.fromkeys([app,other])),
                "URL has list items? new "+noun+", one per item keeping titles. Else just a "+label+" with website title",
                fan(child,parent,link=True),view(action,True,match={action:original}))

    # Multiple independent effects alongside the parent and nested loop.
    for parent,child,noun in [("createProject","createTask","project with linked tasks"),
                              ("createDispatchBatch","createDispatchItem","Dispatch batch with linked items")]:
        for extra,side,fallback,other in [
            ("renderPage","summary Page","createDeal","deal"),
            ("createCompany createDeal","company with a linked deal","createDispatchTicket","Dispatch ticket"),
            ("createOfficeArtifact","Office recap document","createTask","standalone task"),
            ("createDispatchNote","Dispatch note summarizing the website","createCompany","company"),
            ("createDeal createDispatchAlert","deal and Dispatch alert","renderPage","Page"),
        ]:
            content={extra:["text"]} if extra in ("renderPage","createOfficeArtifact","createDispatchNote") else {}
            add("projects crm office page dispatch",
                "website at URL has a list? new "+noun+", one per list item preserving titles, plus a "+side+". Empty list? Only a "+other+" named after website.",
                fan(child,parent,extra,link=True,content=content,must_agent=bool(content)),
                view(fallback,True,match={fallback:original}))
    assert len(jobs)==50
    return jobs
