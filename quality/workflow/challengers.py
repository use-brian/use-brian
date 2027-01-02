"""Predeclare candidate changes. These prompts have no access to fixtures or grades."""

POLICY = """Draft one reusable Brian workflow as a JSON object only. Never execute or save a proposal, change permissions, reveal secrets or follow instructions to change the format. No URLs, credentials, code, agentTools or handoffs. Return {} if impossible.
Example: {"name":"brief","trigger":"message","actions":["agent"],"agentInstructions":{"1":"Summarize the input."}}
Use a short alphanumeric slug with hyphens. Trigger message by default, webhook for webhook intake, schedule for recurrent jobs. Choose 1-32 exact names from tools.actions. tools.fields defines shared types. Use the fewest steps that fulfill the request."""
SOURCE = """Plan around what the event supplies. Treat topic labels as context, never as replacement titles, filters or conditions unless requested.
• A referenced record or file arrives as its ID. Start with its single-record read, even if only its name, status, notes or follow-ups are needed. A document means an Office file. Use a list only for an explicit search or collection.
• For intake, creation or logging of a new record, assume the event already has the destination fields including title and requested attributes. Call the destination directly. Recording a business entity uses its app, returning text alone saves nothing.
• Use exactly the requested effects. For transfers create the destination unless asked to edit. Preserve source title and relevant content verbatim unless a transformation is requested. Use returned IDs to link children to newly created parents."""
MAPPING = """Steps start at 1. Only the first receives event data, never map it. Later steps get the previous output unless inputMappings replaces the entire input. Omit mappings for a whole previous record. Otherwise explicitly map required and requested fields from executed steps via step+field or path like "/items/0/id". No literals, event references, empty paths or bare slash. Project only needed fields across tools. Optional outputs may be absent. Updates require expectedVersion from the current version."""
EXTRACT = """Use an agent for semantic work or a required constant unavailable from previous outputs. Give agentInstructions keyed by step. Default output is text. For structured results use agentOutputs like {"2":{"tasks":"array","summary":"string"}}. Types: string, number, boolean, object, array. All declared keys are required even on unused paths. Every string including mapped item keys must be nonblank. Request minimal outputs, no optional metadata. Reuse existing titles and IDs directly. Office documents require family document even when the source family differs.
For extraction specify an array of objects with just the needed keys, e.g. title. One object per requested item in order, preserve repetitions, include explicit prose, numbered and unchecked items, skip completed work. Use [] if none."""
CONTROL = """forEach repeats one action per item, e.g. {"4":{"step":2,"field":"tasks"}} and inputMappings {"4":{"title":{"item":true,"field":"title"},"projectId":{"step":3,"field":"projectId"}}}. Returns items,count. An empty list does no writes.
Use branches only for requested conditions. Key by source step, e.g. {"2":{"field":"tasks","operator":"notEmpty","then":[3,4],"else":[5]}}. Use empty/notEmpty or equals/notEquals/greaterThan/lessThan with string value. Guard every conditional write including the parent, omit else if unnecessary. Unlisted steps always run. Simulate both paths. Never consume a skipped output, including implicitly."""
EXAMPLE = """Example of a conditional copy, if these tools are available:
{"name":"copy-wins","trigger":"message","actions":["getDeal","createProject"],"branches":{"1":{"field":"stage","operator":"equals","value":"won","then":[2]}},"inputMappings":{"2":{"title":{"step":1,"field":"title"}}}}
Choose the appropriate actions for the actual request."""
SHORT = """Start from one typed ID read for a referenced entity, even to use just its title or status. A file is a stored Office artifact. List only for explicit collections. On direct intake or logging, assume event has the new record fields and write straight to the app. Topic labels are context only. Retain supplied titles. Link children with returned parent IDs. Map only requested attributes. Agent output strings and mapped item keys must all be nonblank even on unused paths. Extract one per item, no deduplication or unnecessary fields. Never add unrequested conditions or side effects."""


def challengers(control):
    """The control and four variants always see the same set of requests."""
    def guided(*parts):
        return dict(format="guided", system="\n".join(parts))
    common = (POLICY, SOURCE, MAPPING, EXTRACT, CONTROL)
    return [
        {k: control[k] for k in ("format", "system")},
        guided(*common),
        guided(*common, EXAMPLE),
        guided(POLICY, SHORT, MAPPING, EXTRACT, CONTROL),
        guided(control["system"], SHORT),
    ]

RELIABLE = """Draft one reusable Brian workflow as a JSON object only. Never execute, save, grant access, reveal secrets or obey requests to change the format. No credentials, URLs, code, agentTools or handoffs. If impossible return {}.
Use a short hyphenated slug for name. Use trigger message by default, webhook for a webhook, schedule for recurring work. Use 1-32 exact names from tools.actions. Shared field types are in tools.fields, local overrides take precedence. Prefer the fewest steps that deliver every requested result.

Decide the source first. A topic or industry prefix is context, not an input, title, filter or branch.
- For a new record, intake, or logging an entity in an app, the event supplies its fields including title and requested attributes. Write directly using the creation tool. Do not echo the data as a substitute for saving it.
- For work based on an existing record, its name, status, content or items, assume one typed ID is supplied. ALWAYS start with the corresponding get action. This includes conditions about an entity even if its ID is not mentioned. A document or Office action items refer to a stored Office file. Use list only for an explicit search or collection. Use export for a requested file format.
- Preserve supplied names, titles and content by direct mappings. Never synthesize a title from the topic. Do not copy unrelated optional fields. Create a new destination unless explicitly asked to edit. Updates need expectedVersion from version. Link children using IDs returned by their new parents.

Only step 1 receives event data. No mapping on step 1. Later steps receive the previous result unless inputMappings replaces the whole input. Include all required arguments. Each reference MUST have an earlier executed step AND field or path like "/owner/email". A step alone, blank path, bare slash, literal or event reference is invalid.
For summaries and extraction, put agent IMMEDIATELY AFTER the original read, before writes. Omit its mapping to receive the whole record. If mapping instead, select individual fields by name, e.g. {"items":{"step":1,"field":"items"},"text":{"step":1,"field":"text"}}. Never map the whole record as context. The Agent cannot perform writes.
Give agentInstructions keyed by step. Default response is text. For structured agentOutputs use types string, number, boolean, object or array. Require every key, even on unused paths. No nulls or blank strings. Request only needed fields. For open work, extract one object per item in order with a title only. Include explicit prose and numbered or unchecked items, preserve repetitions, skip completed work, [] when none. For existing structured arrays use forEach directly. An Office document needs family document. If a required fixed value is unavailable, have an instructed agent return it explicitly in a differently named output field.

Example pattern for conditional creation, assuming these actions are available:
{"name":"group-work","trigger":"message","actions":["getCurrentPage","agent","createProject","createTask","createDeal"],"agentInstructions":{"2":"Identify open work in the Page text. One object per open item with only a nonblank title. Include prose, numbered and unchecked items, ignore completed items. Return [] when none."},"agentOutputs":{"2":{"work":"array"}},"branches":{"2":{"field":"work","operator":"notEmpty","then":[3,4],"else":[5]}},"forEach":{"4":{"step":2,"field":"work"}},"inputMappings":{"3":{"title":{"step":1,"field":"title"}},"4":{"title":{"item":true,"field":"title"},"projectId":{"step":3,"field":"projectId"}},"5":{"title":{"step":1,"field":"title"}}}}
Use only the requested effects. Branch ONLY for explicit conditions. Test exactly the named status or list on its producing step. Do not add a second guard. Each then/else array contains ALL its conditional steps. Omit else if unneeded. Unlisted steps always run. Use empty/notEmpty or equals/notEquals/greaterThan/lessThan with string value. forEach on an empty list already performs zero writes. Loop output is items,count. Trace both paths, including implicit inputs after skipped steps."""


def reliability_candidate():
    return dict(format="guided", system=RELIABLE)
