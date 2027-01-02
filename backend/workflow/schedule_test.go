package workflow

import (
	"encoding/json"
	"testing"
)

func TestEventConditions(t *testing.T) {
	e := Event{Trigger: TriggerWebhook, Metadata: Metadata{User: &User{ID: "Ada"}}, Data: json.RawMessage(`{"order":{"total":9007199254740993},"active":true,"tags":["rush"],"name":"North","empty":null}`)}
	conditions := []Condition{
		{Path: "/metadata/user/id", Operator: "equals", Value: "Ada"},
		{Path: "/data/order/total", Operator: "greaterThan", Value: "9007199254740992"},
		{Field: "tags", Operator: "contains", Value: "rush"}, {Field: "name", Operator: "startsWith", Value: "Nor"},
		{Field: "active", Operator: "equals", Value: "true"}, {Field: "empty", Operator: "empty"},
		{Field: "unknown", Operator: "missing"}, {Path: "/trigger", Operator: "equals", Value: "webhook"},
	}
	e.Filter = &EventFilter{Mode: "all", Conditions: conditions}
	if err := e.Filter.validate(); err != nil || !e.Matches() {
		t.Fatal("all", err)
	}
	e.Filter.Conditions = append(conditions, Condition{Field: "unknown", Operator: "notEquals", Value: "x"})
	if e.Matches() {
		t.Fatal("absent field should not satisfy notEquals")
	}
	e.Filter.Mode = "any"
	if !e.Matches() {
		t.Fatal("any")
	}
	for _, bad := range []Condition{{Field: "a", Operator: "execute"}, {Field: "a", Operator: "lessThan", Value: "xx"}, {Path: "/metadata/~3", Operator: "missing"}, {Path: "/secrets", Operator: "exists"}, {Operator: "exists"}} {
		e.Filter.Conditions = []Condition{bad}
		if e.Filter.validate() == nil {
			t.Fatal(bad)
		}
	}
}
