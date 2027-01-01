package registry

import (
	"net/http"
	"os"

	"use-brian-v2/backend/tools"
)

// Connectors defines the actions available to incoming events. Leave a
// service URL unset to disable its tools. Categories describe the capability.
func Connectors() []tools.Definition {
	var defs []tools.Definition
	if endpoint := os.Getenv("WORKFLOW_CONTACTS_API_URL"); endpoint != "" {
		defs = append(defs, tools.Definition{
			Name:        "lookup_contact",
			Categories:  []tools.Category{tools.DataRetrieval, tools.Contacts},
			Description: "Look up an email address and welcome message by customer ID.",
			InputSpec: tools.DataSpec{
				Description: "Identify the customer whose contact details are needed.",
				Fields: map[string]tools.Field{
					"customerId": {Type: "string", Description: "Customer identifier in the contacts service."},
				},
			},
			OutputSpec: tools.DataSpec{
				Description: "Contact details and a welcome message ready for an email step.",
				Fields: map[string]tools.Field{
					"email": {Type: "string", Description: "Customer's email address."},
					"text":  {Type: "string", Description: "Personalized welcome message for this customer."},
				},
			},
			Type:     tools.API,
			URL:      endpoint,
			Method:   http.MethodGet,
			TokenEnv: "CONTACTS_API_TOKEN",
			Input:    map[string]string{"id": "customerId"},
		})
	}
	if endpoint := os.Getenv("WORKFLOW_MAIL_MCP_URL"); endpoint != "" {
		defs = append(defs, tools.Definition{
			Name:        "send_email",
			Categories:  []tools.Category{tools.Email, tools.Communication},
			Description: "Send an email to the supplied address with the provided message text.",
			InputSpec: tools.DataSpec{
				Description: "Recipient and message for one outgoing email.",
				Fields: map[string]tools.Field{
					"email": {Type: "string", Description: "Recipient's email address."},
					"text":  {Type: "string", Description: "Plain-text body of the email."},
				},
			},
			OutputSpec: tools.DataSpec{
				Description: "Submission receipt from the mail service. Acceptance does not confirm delivery.",
				Fields: map[string]tools.Field{
					"accepted": {Type: "boolean", Description: "Whether the service accepted the message for sending."},
				},
			},
			Type:     tools.MCP,
			URL:      endpoint,
			Tool:     "send_email",
			TokenEnv: "MAIL_MCP_TOKEN",
			Input:    map[string]string{"to": "email", "body": "text"},
		})
	}
	return defs
}
