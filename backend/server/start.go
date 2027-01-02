// Package server wires HTTP handlers, workspace authentication and startup recovery.
package server

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"time"

	"use-brian-v2/backend/config"
	"use-brian-v2/backend/plugins/builtin"
	"use-brian-v2/backend/postgres"
	"use-brian-v2/backend/registry"
	"use-brian-v2/backend/tools"
)

// Run loads deployment settings, recovers pending workflows and starts the API.
func Run() error {
	if err := config.LoadEnvironment(); err != nil {
		return err
	}
	deployment, err := loadDeployment()
	if err != nil {
		return err
	}
	if deployment.provider != nil {
		defer deployment.provider.Close()
	}
	return serveDeployment(deployment)
}

func serveDeployment(deployment deployment) error {
	handlers := registry.Actions()
	catalog, err := tools.Register(registry.Connectors(), handlers)
	if err != nil {
		return err
	}
	for name := range handlers {
		if builtin.IsBuiltin(name) {
			return errors.New("tool name reserved for built-in provider: " + name)
		}
	}
	// Keep the base catalog free of workspace-specific authoring closures.
	if os.Getenv("DATABASE_URL") == "" {
		if err := registry.ConfigurePlanner(handlers, catalog); err != nil {
			return err
		}
	} else if _, _, err := registry.ForWorkspace(nil, postgres.Workspace{}, handlers, catalog, nil); err != nil {
		return err
	}
	var store *postgres.Store
	if url := os.Getenv("DATABASE_URL"); url != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		store, err = postgres.Open(ctx, url)
		cancel()
		if err != nil {
			return errors.New("PostgreSQL initialization failed. Check DATABASE_URL and schema permissions.")
		}
		defer store.Close()
		if err := deployment.recoverWorkspaces(context.Background(), store, handlers, catalog); err != nil {
			return err
		}
	}
	server := &http.Server{
		Addr:              "127.0.0.1:8080",
		Handler:           deployment.routes(store, handlers, catalog),
		ReadHeaderTimeout: 5 * time.Second,
	}
	listener, err := net.Listen("tcp", server.Addr)
	if err != nil {
		return err
	}
	if store != nil {
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); deployment.scheduleLoop(ctx, store, handlers, catalog) }()
		defer func() { cancel(); <-done }()
	}
	log.Printf("API listening on http://%s", server.Addr)
	return server.Serve(listener)
}
