package main

import (
	"log"

	"use-brian-v2/backend/server"
)

func main() {
	if err := server.Run(); err != nil {
		log.Fatal(err)
	}
}
