// Package config loads deployment settings and resolves model defaults.
package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/joho/godotenv"
)

// LoadEnvironment runs before any clients or workspace handlers are built.
// The process environment takes precedence, including explicitly empty values.
func LoadEnvironment() error {
	dir, err := os.Getwd()
	if err != nil {
		return err
	}
	paths := []string{".env"}
	if filepath.Base(dir) == "backend" {
		paths = append(paths, filepath.Join("..", ".env"))
	}
	for _, path := range paths {
		err := godotenv.Load(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			// Parser errors can contain an entire line, including credentials.
			return fmt.Errorf("cannot load %s: check permissions and dotenv syntax", path)
		}
		return nil
	}
	return nil
}
