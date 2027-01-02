package workflow

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/robfig/cron/v3"
)

// Schedule is part of a saved definition, never supplied by an incoming event.
// Time and Datetime are wall-clock values in Timezone, not the API server's zone.
type Schedule struct {
	Type       string          `json:"type"`
	Timezone   string          `json:"timezone"`
	Datetime   string          `json:"datetime,omitempty"`
	Time       string          `json:"time,omitempty"`
	Days       []string        `json:"days,omitempty"`
	DayOfMonth int             `json:"dayOfMonth,omitempty"`
	Expression string          `json:"expression,omitempty"`
	Data       json.RawMessage `json:"data,omitempty"`
	Paused     bool            `json:"paused,omitempty"`
}

var standardCron = cron.NewParser(cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow)

// Next returns the next instant strictly after the supplied instant. A nil result
// denotes a paused or spent schedule. Validating even when paused prevents bad
// schedules from being silently activated by a later edit.
func (s Schedule) Next(after time.Time) (*time.Time, error) {
	if s.Timezone == "" || s.Timezone == "Local" || len(s.Timezone) > 128 {
		return nil, errors.New("choose an IANA time zone, such as Europe/London")
	}
	loc, err := time.LoadLocation(s.Timezone)
	if err != nil {
		return nil, errors.New("unknown schedule time zone")
	}
	if s.Data != nil && (!json.Valid(s.Data) || !bytes.HasPrefix(bytes.TrimSpace(s.Data), []byte("{")) || len(s.Data) > 256<<10) {
		return nil, errors.New("schedule data must be a JSON object of at most 256 KiB")
	}
	clock := s.Type == "daily" || s.Type == "weekly" || s.Type == "monthly"
	if (!clock && s.Time != "") || (s.Type != "once" && s.Datetime != "") || (s.Type != "weekly" && len(s.Days) != 0) || (s.Type != "monthly" && s.DayOfMonth != 0) || (s.Type != "cron" && s.Expression != "") {
		return nil, errors.New("unexpected fields for schedule type")
	}
	if s.Type == "once" {
		// Accept an explicit offset too, for disambiguating a repeated local hour.
		t, err := time.Parse(time.RFC3339, s.Datetime)
		if err != nil {
			layout := "2006-01-02T15:04"
			if len(s.Datetime) == 19 {
				layout += ":05"
			}
			t, err = time.ParseInLocation(layout, s.Datetime, loc)
			if err != nil || t.Format(layout) != s.Datetime {
				return nil, errors.New("enter a valid one-time date and time in the selected zone")
			}
		}
		t = t.UTC().Truncate(time.Microsecond)
		if s.Paused || !t.After(after) {
			return nil, nil
		}
		return &t, nil
	}
	expr := s.Expression
	if clock {
		at, err := time.Parse("15:04", s.Time)
		if err != nil || at.Format("15:04") != s.Time {
			return nil, errors.New("schedule time must be HH:MM")
		}
		dom, dow := "*", "*"
		if s.Type == "weekly" {
			seen := map[string]bool{}
			var days []string
			for _, day := range s.Days {
				d := strings.ToUpper(day)
				switch d {
				case "SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT":
				default:
					return nil, errors.New("use weekday names MON through SUN")
				}
				if seen[d] {
					return nil, errors.New("duplicate weekday")
				}
				seen[d] = true
				days = append(days, d)
			}
			if len(days) == 0 {
				return nil, errors.New("select at least one weekday")
			}
			dow = strings.Join(days, ",")
		}
		if s.Type == "monthly" {
			if s.DayOfMonth < 1 || s.DayOfMonth > 31 {
				return nil, errors.New("day of month must be 1 to 31")
			}
			dom = fmt.Sprint(s.DayOfMonth)
		}
		expr = fmt.Sprintf("%d %d %s * %s", at.Minute(), at.Hour(), dom, dow)
	} else if s.Type != "cron" {
		return nil, errors.New("unknown schedule type")
	}
	if len(expr) > 256 || len(strings.Fields(expr)) != 5 || strings.ContainsAny(expr, "@=") {
		return nil, errors.New("cron requires five fields: minute hour day month weekday")
	}
	spec, err := standardCron.Parse(expr)
	if err != nil {
		return nil, errors.New("invalid five-field cron expression")
	}
	next := spec.Next(after.In(loc))
	if next.IsZero() {
		return nil, errors.New("schedule has no upcoming occurrence")
	}
	if clock {
		// An ordinary daily/weekly/monthly appointment fires only once on a
		// fall-back date, even though a cron expression can match both instants.
		transition, _ := next.ZoneBounds()
		if !transition.IsZero() {
			_, before := transition.Add(-time.Second).Zone()
			_, current := next.Zone()
			earlier := next.Add(time.Duration(current-before) * time.Second)
			if before > current && !earlier.After(after) && earlier.Format("2006-01-02 15:04") == next.Format("2006-01-02 15:04") {
				next = spec.Next(next)
			}
		}
	}
	if s.Paused {
		return nil, nil
	}
	next = next.UTC()
	return &next, nil
}
