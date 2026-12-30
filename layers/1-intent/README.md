# Layer 1: Intent

Status: built.

- `AGENTS.md` enforces the first-message rule: restate the goal and name the smallest change before editing code.
- Public MIT `pstack` skills (`poteto-mode`, `how`, `in-your-own-words`, `principle-*`) are baked into `localhost/sf-agent:local` at `/opt/pstack/skills` (`$PSTACK_SKILLS`).
- `README.md` carries a Mermaid diagram of the 7-layer Software Factory.

Run `make check-1` to verify and `make prove-1` to test planted mutants.
