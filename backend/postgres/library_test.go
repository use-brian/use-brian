package postgres

import (
	"errors"
	"testing"
)

func TestConnectorIdentity(t *testing.T) {
	for _, tc := range []struct {
		name, member string
		run          *Run
		allowed      bool
	}{
		{"direct", "Alex", nil, true},
		{"anonymous", "", nil, false},
		{"personal", "Alex", &Run{workspace: "work", actor: "Alex", tag: "personal:Alex"}, true},
		{"recovered personal", "", &Run{workspace: "work", actor: "Alex", tag: "personal:Alex"}, true},
		{"workspace", "Alex", &Run{workspace: "work", actor: "Alex", tag: "workspace"}, false},
		{"team", "Alex", &Run{workspace: "work", actor: "Alex", tag: "team:Design"}, false},
		{"foreign actor", "Other", &Run{workspace: "work", actor: "Alex", tag: "personal:Alex"}, false},
		{"foreign audience", "Alex", &Run{workspace: "work", actor: "Alex", tag: "personal:Other"}, false},
		{"foreign workspace", "Alex", &Run{workspace: "other", actor: "Alex", tag: "personal:Alex"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			if tc.run != nil {
				ctx = tc.run.WithRun(ctx)
			}
			s := Store{workspace: "work", member: tc.member}
			workspace, actor, err := s.ConnectorIdentity(ctx)
			if tc.allowed {
				if err != nil || workspace != "work" || actor != "Alex" {
					t.Fatal(workspace, actor, err)
				}
			} else if !errors.Is(err, ErrAccess) || actor != "" || workspace != "" {
				t.Fatal("unexpected connection authority")
			}
		})
	}
}
