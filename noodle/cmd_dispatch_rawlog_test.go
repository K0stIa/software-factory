package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestRedactRawSecretsFindsTokenAfterEscapedNewline(t *testing.T) {
	secret := "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	line, _ := json.Marshal(map[string]any{
		"type": "item.completed",
		"item": map[string]any{"text": "first line\n" + secret + "\nAuthorization: Bearer abc.def"},
	})
	usage := `{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":8,"output_tokens":1}}`
	out := redactRawSecrets(string(line) + "\n" + usage + "\nplain\n" + secret)
	if strings.Contains(out, secret) || strings.Contains(out, "abc.def") {
		t.Fatalf("secret not redacted: %s", out)
	}
	if !strings.Contains(out, "cached_input_tokens") {
		t.Fatalf("usage must be preserved: %s", out)
	}
	for _, l := range strings.Split(strings.TrimSpace(out), "\n") {
		if strings.HasPrefix(l, "{") && !json.Valid([]byte(l)) {
			t.Fatalf("redacted JSON line is invalid: %s", l)
		}
	}
}
