package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestRedactRawSecretsFindsTokenAfterEscapedNewline(t *testing.T) {
	secret := "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	line := []byte(`{"type":"item.completed","item":{"text":"first line\u000a` + secret + `\nAuthorization: Bearer abc.def"}}`)
	if !strings.Contains(string(line), string(rune(92))+"u000a") || !json.Valid(line) {
		t.Fatalf("fixture must be valid JSON with a unicode-escaped newline: %s", line)
	}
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

func TestRedactRawTextAfterEscapesAndPrefixes(t *testing.T) {
	secret := "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	gh := "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123"
	bs := string(rune(92))
	q := bs + "\""
	cases := []string{
		"[worker] {" + q + "text" + q + ":" + q + "x" + bs + "n" + secret + q + "}",
		"{" + q + "outer" + q + ":{" + q + "inner" + q + ":" + q + "y" + bs + "n" + gh + q + "}",
		"  " + q + "pretty" + q + ": " + q + "z" + bs + "t" + secret + q + ",",
		"{" + q + "text" + q + ":" + q + "cut" + bs + "n" + secret,
	}
	for _, c := range cases {
		out := redactRawSecrets(c)
		if strings.Contains(out, secret) || strings.Contains(out, gh) {
			t.Fatalf("secret not redacted in %q: %s", c, out)
		}
	}
	if got := redactRawText("abc" + secret); got != "abc"+secret {
		t.Fatalf("token inside a word must not match: %s", got)
	}
}
