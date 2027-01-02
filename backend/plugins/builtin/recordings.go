package builtin

import (
	"context"
	"slices"
	"strings"

	"use-brian-v2/backend/postgres"
)

var recordingActions = map[string]bool{}

func init() {
	for _, t := range []tool{
		{"page", "saveRecording", "Attach a recording to an existing Page. For audio, follow with uploadRecordingPart for every part.", "pageId parts", "mimeType transcript", "recordingId pageId transcript parts mimeType", true},
		{"page", "uploadRecordingPart", "Upload an immutable zero-based chunk of up to 512 KiB of audio.", "recordingId part base64", "", "recordingId part", true},
		{"page", "listRecordings", "List recordings on visible, active Pages, optionally restricted to pageId.", "", "pageId offset", "items", false},
		{"page", "searchRecording", "Search visible recording titles and transcripts.", "query", "pageId offset", "items", false},
		{"page", "readRecordingTranscript", "Read a recording's saved transcript and audio metadata.", "recordingId", "", "recordingId pageId title transcript parts mimeType", false},
		{"page", "getRecordingDownload", "Return one base64 audio chunk for playback.", "recordingId part", "", "base64 part", false},
	} {
		recordingActions[t.name] = true
		registry = append(registry, t)
	}
}

func recordingCall(ctx context.Context, lib *postgres.Library, name string, raw []byte, key string) (any, error) {
	var in struct {
		PageID, RecordingID, Transcript, Query, MimeType string
		Parts, Part, Offset                              int
		Base64                                           []byte
	}
	if decode(raw, &in) != nil || in.Offset < 0 || len(in.Transcript) > 256<<10 || strings.ContainsRune(in.Transcript, 0) {
		return nil, invalid
	}
	switch name {
	case "saveRecording":
		if in.Parts < 0 || in.Parts > 128 || in.Parts == 0 && strings.TrimSpace(in.Transcript) == "" || in.Parts > 0 && !slices.Contains([]string{"audio/webm", "audio/mp4", "audio/ogg", "audio/mpeg", "audio/wav"}, in.MimeType) {
			return nil, invalid
		}
		if in.Parts == 0 {
			in.MimeType = ""
		}
		return lib.SaveRecording(ctx, postgres.Recording{PageID: in.PageID, Mime: in.MimeType, Transcript: in.Transcript, Parts: in.Parts}, key)
	case "uploadRecordingPart", "getRecordingDownload":
		if name == "uploadRecordingPart" && (len(in.Base64) == 0 || len(in.Base64) > 512<<10) {
			return nil, invalid
		}
		b, err := lib.AudioPart(ctx, in.RecordingID, in.Part, in.Base64)
		if err != nil {
			return nil, err
		}
		if name == "uploadRecordingPart" {
			return map[string]any{"recordingId": in.RecordingID, "part": in.Part}, nil
		}
		return map[string]any{"base64": b, "part": in.Part}, nil
	case "readRecordingTranscript":
		if in.RecordingID == "" {
			return nil, invalid
		}
		rows, err := lib.Recordings(ctx, "", in.RecordingID, "", 0)
		if err != nil {
			return nil, err
		}
		if len(rows) != 1 {
			return nil, postgres.ErrMissing
		}
		return rows[0], nil
	default:
		rows, err := lib.Recordings(ctx, in.PageID, "", in.Query, in.Offset)
		return map[string]any{"items": rows}, err
	}
}
