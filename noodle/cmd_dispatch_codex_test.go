package main

import "testing"

func TestExtractAgentTextCodex(t *testing.T) {
	raw := "Reading additional input from stdin. Close stdin to start the turn.\n" +
		`{"type":"thread.started","thread_id":"x"}` + "\n" +
		`{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"ls"}}` + "\n" +
		`{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"{\"tickets\":[]}","phase":"final_answer"}}` + "\n" +
		`{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}` + "\n"
	if got := extractAgentText(raw); got != "{\"tickets\":[]}\n" {
		t.Fatalf("codex final agent message must be returned, got %q", got)
	}
	claude := `{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}` + "\n" +
		`{"type":"result","result":"done"}` + "\n"
	if got := extractAgentText(claude); got != "done\n" {
		t.Fatalf("claude result must be unchanged, got %q", got)
	}
	if got := extractAgentText("plain grok text\n"); got != "plain grok text\n" {
		t.Fatalf("non-JSON output must pass through, got %q", got)
	}
}
