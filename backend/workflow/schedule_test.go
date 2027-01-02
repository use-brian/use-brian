package workflow

import (
	"encoding/json"
	"testing"
	"time"
)

func TestScheduleCalendar(t *testing.T) {
	for _, tc := range []struct {
		name, from, want string
		s                Schedule
	}{
		{"once", "2027-01-01T00:00:00Z", "2027-01-02T03:45:00Z", Schedule{Type: "once", Timezone: "Asia/Kathmandu", Datetime: "2027-01-02T09:30"}},
		{"spent", "2027-01-01T00:00:00Z", "", Schedule{Type: "once", Timezone: "UTC", Datetime: "2027-01-01T00:00:00Z"}},
		{"paused", "2027-01-01T00:00:00Z", "", Schedule{Type: "daily", Timezone: "UTC", Time: "10:00", Paused: true}},
		{"daily", "2027-01-05T00:00:00Z", "2027-01-05T00:05:00Z", Schedule{Type: "daily", Timezone: "Asia/Tokyo", Time: "09:05"}},
		{"weekly", "2027-01-04T09:00:00Z", "2027-01-06T09:00:00Z", Schedule{Type: "weekly", Timezone: "UTC", Time: "09:00", Days: []string{"mon", "WED"}}},
		{"short month", "2027-01-31T00:00:00Z", "2027-03-31T00:00:00Z", Schedule{Type: "monthly", Timezone: "UTC", Time: "00:00", DayOfMonth: 31}},
		{"named cron", "2027-01-08T17:45:05Z", "2027-01-11T09:00:00Z", Schedule{Type: "cron", Timezone: "UTC", Expression: "*/15 9-17 * * MON-FRI"}},
		{"DST spring gap", "2026-03-08T05:00:00Z", "2026-03-09T06:30:00Z", Schedule{Type: "daily", Timezone: "America/New_York", Time: "02:30"}},
		{"DST fall appointment", "2026-11-01T05:30:00Z", "2026-11-02T06:30:00Z", Schedule{Type: "daily", Timezone: "America/New_York", Time: "01:30"}},
		{"DST fall cron", "2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z", Schedule{Type: "cron", Timezone: "America/New_York", Expression: "30 1 * * *"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			from, err := time.Parse(time.RFC3339, tc.from)
			if err != nil {
				t.Fatal(err)
			}
			got, err := tc.s.Next(from)
			if err != nil {
				t.Fatal(err)
			}
			if got == nil && tc.want != "" || got != nil && got.Format(time.RFC3339) != tc.want {
				t.Fatalf("got %v, want %s", got, tc.want)
			}
		})
	}
}

func TestInvalidSchedule(t *testing.T) {
	for _, s := range []Schedule{
		{Type: "once", Timezone: "America/New_York", Datetime: "2026-03-08T02:30"},
		{Type: "monthly", Timezone: "UTC", Time: "12:00", DayOfMonth: 32},
		{Type: "daily", Timezone: "Bad/City", Time: "12:00"},
		{Type: "daily", Timezone: "UTC", Time: "24:00"},
		{Type: "weekly", Timezone: "UTC", Time: "12:00"},
		{Type: "weekly", Timezone: "UTC", Time: "12:00", Days: []string{"mon", "MON"}},
		{Type: "cron", Timezone: "UTC", Expression: "* * * * * *"},
		{Type: "cron", Timezone: "UTC", Expression: "0 0 31 2 *"},
		{Type: "cron", Timezone: "UTC", Expression: "0 24 * * *"},
		{Type: "cron", Timezone: "UTC", Expression: "@every 2m"},
		{Type: "daily", Timezone: "UTC", Time: "12:00", Data: json.RawMessage(`[]`)},
	} {
		if _, err := s.Next(time.Now()); err == nil {
			t.Errorf("accepted %+v", s)
		}
	}
}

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
