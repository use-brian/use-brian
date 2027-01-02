// A development-only MCP server. Bind a fresh local port and publish no data.
package main

import (
	"fmt"
	"log"
	"net"
	"net/http"
	"time"
	"use-brian-v2/backend/plugins/dispatch"
)

func main() {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.Handle("/mcp", http.MaxBytesHandler(dispatch.Handler(), 1<<20))
	s := http.Server{Handler: mux, ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second, IdleTimeout: 20 * time.Second}
	fmt.Printf("http://%s/mcp\n", l.Addr())
	log.Fatal(s.Serve(l))
}
