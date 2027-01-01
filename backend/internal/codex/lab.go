//go:build workflowlab

package codex

import (
	"context"
	"encoding/json"
	"slices"
	"strconv"
	"time"
)

// LabCall has its own instructions, input, thread, usage and outcome. Only
// synthetic benchmark calls from a single test process enter a group.
type LabCall struct {
	Context context.Context
	System  string
	Input   any
	Answer  string
	Elapsed time.Duration
}

const MaxLabBatch = 5

func (m *Manager) LabBatch(ctx context.Context, model string, calls []*LabCall) {
	if len(calls) == 0 || len(calls) > MaxLabBatch {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 55*time.Second)
	defer cancel()
	if !m.enter(ctx) {
		return
	}
	defer m.leave()
	if model != m.Model() {
		return
	}
	s, err := m.status(ctx)
	if err != nil || !s.Connected || !slices.Contains(s.Models, model) {
		return
	}
	session, err := m.open(ctx, true)
	if err != nil {
		return
	}
	defer session.close()
	if p, ok := session.(*peer); ok {
		p.labTurns(ctx, model, calls)
	}
}

// Keep account operations serialized. A single app-server owns the OAuth
// session and creates one independent ephemeral thread per request.
func (p *peer) labTurns(ctx context.Context, model string, calls []*LabCall) {
	start := time.Now()
	slots := map[string]int{}
	pending := map[string]int{}
	turns := make([]textTurn, len(calls))
	params := make([]any, len(calls))
	for i, c := range calls {
		raw, err := json.Marshal(c.Input)
		if err != nil || len(raw) > 6<<20 {
			return
		}
		id, err := p.startThread(ctx, model, c.System)
		if err != nil {
			return
		}
		if _, exists := slots[id]; exists {
			return
		}
		slots[id] = i
		params[i] = turnParams(id, raw)
		turns[i].usage, _ = c.Context.Value(usageKey{}).(*Usage)
	}
	for i, args := range params {
		p.seq++
		pending[strconv.Itoa(p.seq)] = i
		if p.send(ctx, map[string]any{"method": "turn/start", "params": args, "id": p.seq}) != nil {
			return
		}
	}
	for len(slots) > 0 {
		msg, err := p.next(ctx)
		if err != nil {
			return
		}
		if msg.Method == "" {
			var ack turnStart
			i, ok := pending[string(msg.ID)]
			if !ok || json.Unmarshal(msg.Result, &ack) != nil || ack.Turn.ID == "" {
				return
			}
			turns[i].id = ack.Turn.ID
			delete(pending, string(msg.ID))
			continue
		}
		var n turnEvent
		if json.Unmarshal(msg.Params, &n) != nil {
			continue
		}
		i, ok := slots[n.ThreadID]
		if !ok || turns[i].id == "" {
			continue
		}
		done, err := turns[i].receive(msg.Method, n)
		if err != nil || done {
			if err == nil {
				calls[i].Answer = turns[i].answer
			}
			calls[i].Elapsed = time.Since(start)
			delete(slots, n.ThreadID)
		}
	}
}
