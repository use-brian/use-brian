package google

import (
	"crypto/rand"
	"net/url"
	"time"
)

const calendarAPI = "https://www.googleapis.com/calendar/v3"

func (s *session) calendar(name string, a inputs) (object, error) {
	id := a.segment("calendarId")
	if id == "" {
		id = "primary"
	}
	events := calendarAPI + "/calendars/" + id + "/events"
	event := events + "/" + a.segment("eventId")
	q := a.query("sendUpdates")
	switch name {
	case "googleCalendarListCalendars":
		return s.api("GET", calendarAPI+"/users/me/calendarList", a.query("pageToken"), nil)
	case "googleCalendarListEventColors":
		return s.api("GET", calendarAPI+"/colors", nil, nil)
	case "googleCalendarListEvents":
		q = a.query("timeMin", "timeMax", "pageToken")
		q.Set("orderBy", "startTime")
		q.Set("singleEvents", "true")
		q.Set("maxResults", a.limit(20, 2500))
		if q.Get("timeMin") == "" && q.Get("pageToken") == "" {
			q.Set("timeMin", time.Now().UTC().Format(time.RFC3339))
		}
		if v := a.str("query"); v != "" {
			q.Set("q", v)
		}
		out, err := s.api("GET", events, q, nil)
		if err == nil && q.Get("timeMin") != "" {
			out["timeMin"] = q.Get("timeMin")
		}
		return out, err
	case "googleCalendarGetEvent":
		return s.api("GET", event, nil, nil)
	case "googleCalendarQueryFreeBusy":
		ids := a.list("calendarIds")
		if ids == nil {
			ids = []any{"primary"}
		}
		if len(ids) == 0 || len(ids) > 50 {
			return nil, errInput
		}
		items := []object{}
		for _, id := range ids {
			v, ok := id.(string)
			if !ok || v == "" {
				return nil, errInput
			}
			items = append(items, object{"id": v})
		}
		body := a.pick("timeMin", "timeMax")
		body["items"] = items
		return s.api("POST", calendarAPI+"/freeBusy", nil, body)
	case "googleCalendarDeleteEvent":
		if _, err := s.request("DELETE", event, q, "", nil); err != nil {
			return nil, err
		}
		return object{"deleted": true}, nil
	case "googleCalendarCreateEvent", "googleCalendarUpdateEvent":
		body, err := eventBody(a, q)
		if err != nil {
			return nil, err
		}
		if name == "googleCalendarCreateEvent" {
			return s.api("POST", events, q, body)
		}
		return s.api("PATCH", event, q, body)
	}
	return nil, errInput
}

func eventBody(a inputs, q url.Values) (object, error) {
	body := a.pick("summary", "location", "description", "visibility", "colorId", "recurrence")
	for _, k := range []string{"start", "end"} {
		if v := a.str(k); v != "" {
			boundary := a.pick("timeZone")
			if a["allDay"] == true || a["allDay"] == nil && len(v) == 10 {
				boundary["date"] = v
			} else {
				boundary["dateTime"] = v
			}
			body[k] = boundary
		}
	}
	if attendees := a.list("attendees"); attendees != nil {
		for i, v := range attendees {
			switch guest := v.(type) {
			case string:
				attendees[i] = object{"email": guest}
			case object:
				if _, ok := guest["email"].(string); !ok {
					return nil, errInput
				}
			default:
				return nil, errInput
			}
		}
		body["attendees"] = attendees
	}
	switch a.str("availability") {
	case "busy":
		body["transparency"] = "opaque"
	case "free":
		body["transparency"] = "transparent"
	case "":
	default:
		return nil, errInput
	}
	if conf := a.str("conference"); conf != "" {
		q.Set("conferenceDataVersion", "1")
		switch conf {
		case "none":
			body["conferenceData"] = nil
		case "google_meet":
			body["conferenceData"] = object{"createRequest": object{"requestId": rand.Text(), "conferenceSolutionKey": object{"type": "hangoutsMeet"}}}
		default:
			return nil, errInput
		}
	}
	if len(body) == 0 {
		return nil, errInput
	}
	return body, nil
}
