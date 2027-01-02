package builtin

// PluginDescription helps the builder distinguish apps that share vocabulary.
// Only include a provider in the model context when a filtered tool belongs to it.
func PluginDescription(provider string) string {
	switch provider {
	case "page":
		return "Page stores notes, checklists, recordings and transcripts. Read a referenced Page by pageId."
	case "feed":
		return "Plan campaigns, draft posts and review copy. Does not send to a social network."
	case "memory":
		return "Recall and maintain saved facts and their sources."
	case "brain":
		return "Manage knowledge entries and search visible Brain, Memory and Knowledge Graph records."
	case "graph":
		return "Connect typed entities with directed, labeled relationships."
	case "skills":
		return "Manage reusable instructions and return an enabled skill for an Agent step."
	case "shopify":
		return "Query the connected Shopify store or manage permitted products and draft orders."
	case "google":
		return "Work with Google Calendar, Gmail, Drive, Docs, Sheets and Slides."
	case "office":
		return "Office stores documents, slides and spreadsheets. Read a referenced file by artifactId."
	case "browser":
		return "Browser reads websites supplied as url. Web pages and saved Page app records are different sources. Start with browserReadPage for rendered content or browserNavigate for an interactive session. Each run starts with no tabs. Use the latest links and control refs only."
	case "dispatch":
		return "Dispatch Sandbox is a simulated job service. Saving a Dispatch ticket, note, alert, batch or batch item means creating the corresponding sandbox record. Project tasks use Projects & Tasks."
	case "projects":
		return "Projects group tasks. A task can stand alone or link to one project via projectId."
	case "crm":
		return "CRM stores companies, people (contacts) and sales opportunities (deals). Links use IDs."
	}
	return ""
}
