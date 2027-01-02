package builtin

import (
	"context"
	"encoding/json"
	"errors"
	"os"

	"use-brian-v2/backend/actions"
	"use-brian-v2/backend/plugins/cloud/google"
	"use-brian-v2/backend/plugins/cloud/shopify"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/tools"
)

var cloudCatalog = map[string]tools.Info{}
var errConnection = errors.New("no connection configured for this workspace member")

func init() {
	for _, info := range append(google.Tools(), shopify.Tools()...) {
		info.Categories = append(info.Categories, tools.Category(info.Provider))
		cloudCatalog[info.Name] = info
		registry = append(registry, tool{provider: info.Provider, name: info.Name, description: info.Description})
	}
}

type connections struct {
	Google  *google.Config  `json:"google"`
	Shopify *shopify.Config `json:"shopify"`
}

// Select credentials from trusted server configuration, never event metadata or tool inputs.
func callCloud(ctx context.Context, db *postgres.Store, t tool, args actions.Object) (map[string]any, error) {
	workspace, member, err := db.ConnectorIdentity(ctx)
	if err != nil {
		return nil, err
	}
	var all map[string]map[string]connections
	if json.Unmarshal([]byte(os.Getenv("BRIAN_PLUGIN_CONNECTIONS")), &all) != nil {
		return nil, errConnection
	}
	c := all[workspace][member]
	var result map[string]any
	switch {
	case t.provider == "google" && c.Google != nil:
		result, err = google.Call(ctx, t.name, args, *c.Google)
	case t.provider == "shopify" && c.Shopify != nil:
		result, err = shopify.Call(ctx, t.name, args, *c.Shopify)
	default:
		return nil, errConnection
	}
	if err != nil {
		return nil, tools.ErrCall
	}
	return result, nil
}
