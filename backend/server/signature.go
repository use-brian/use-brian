package server

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"strings"
)

func validSignature(body, secret []byte, signature string) bool {
	if len(secret) == 0 {
		return signature == ""
	}
	digest, ok := strings.CutPrefix(signature, "sha256=")
	if !ok || len(digest) != sha256.Size*2 {
		return false
	}
	got, err := hex.DecodeString(digest)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write(body)
	return hmac.Equal(got, mac.Sum(nil))
}

func signedRequest(secret []byte, serve func(http.ResponseWriter, *http.Request, []byte)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
		if err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				http.Error(w, "event exceeds 1 MiB", http.StatusRequestEntityTooLarge)
				return
			}
			http.Error(w, "cannot read event", http.StatusBadRequest)
			return
		}

		// The existing events API signs the body. Bind library operations to
		// their route so a signed run cannot be redirected to another workflow.
		message := body
		if r.URL.Path != "/api/events" {
			message = append([]byte(r.Method+"\n"+r.URL.EscapedPath()+"\n"), body...)
		}
		if !validSignature(message, secret, r.Header.Get("X-Event-Signature")) {
			http.Error(w, "event signature verification failed", http.StatusUnauthorized)
			return
		}
		serve(w, r, body)
	}
}
