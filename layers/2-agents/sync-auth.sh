#!/bin/sh
# Copies ONLY short-lived access tokens (never refresh tokens) into gitignored secrets/.
# Without refresh tokens, containers cannot rotate or invalidate host OAuth logins.
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
sec="$root/secrets"
mkdir -p "$sec/claude" "$sec/codex" "$sec/grok"
chmod 700 "$sec" "$sec/claude" "$sec/codex" "$sec/grok"

python3 - "$sec" <<'PY'
import json, os, sys

sec = sys.argv[1]
home = os.path.expanduser("~")

# 1. Claude: accessToken only (strip refreshToken, refreshTokenExpiresAt, mcpOAuth)
c_src = os.path.join(home, ".claude", ".credentials.json")
if os.path.exists(c_src):
    c = json.load(open(c_src))
    co = dict(c.get("claudeAiOauth", {}))
    co.pop("refreshToken", None)
    co.pop("refreshTokenExpiresAt", None)
    dst = os.path.join(sec, "claude", ".credentials.json")
    with open(dst, "w") as f:
        json.dump({"claudeAiOauth": co}, f)
    os.chmod(dst, 0o600)
    print("SYNC claude: accessToken only (refreshToken stripped)")
else:
    print("WARN claude: host credentials not found")

# 2. Codex: access_token + id_token + account_id only (strip refresh_token)
x_src = os.path.join(home, ".codex", "auth.json")
if os.path.exists(x_src):
    x = json.load(open(x_src))
    xt = dict(x.get("tokens", {}))
    xt["refresh_token"] = ""
    dst = os.path.join(sec, "codex", "auth.json")
    with open(dst, "w") as f:
        json.dump({
            "auth_mode": x.get("auth_mode", "chatgpt"),
            "OPENAI_API_KEY": None,
            "tokens": xt,
            "last_refresh": x.get("last_refresh"),
        }, f)
    os.chmod(dst, 0o600)
    print("SYNC codex: access_token only (refresh_token stripped)")
else:
    print("WARN codex: host credentials not found")

# 3. Grok: session key only (strip refresh_token)
g_src = os.path.join(home, ".grok", "auth.json")
if os.path.exists(g_src):
    g = json.load(open(g_src))
    gs = dict(g.get("cursor::session", {}))
    gs.pop("refresh_token", None)
    dst = os.path.join(sec, "grok", "auth.json")
    with open(dst, "w") as f:
        json.dump({"cursor::session": gs}, f)
    os.chmod(dst, 0o600)
    print("SYNC grok: session key only (refresh_token stripped)")
else:
    print("WARN grok: host credentials not found")

# Sanity check: verify no non-empty refresh token landed in secrets/
for rel in ("claude/.credentials.json", "codex/auth.json", "grok/auth.json"):
    p = os.path.join(sec, rel)
    if os.path.exists(p):
        d = json.load(open(p))
        flat = json.dumps(d)
        if '"refreshToken"' in flat:
            raise SystemExit(f"ABORT: refreshToken present in {rel}")
        if d.get("tokens", {}).get("refresh_token") or d.get("cursor::session", {}).get("refresh_token"):
            raise SystemExit(f"ABORT: non-empty refresh_token present in {rel}")
print("VERIFY secrets/: zero refresh tokens")
PY
