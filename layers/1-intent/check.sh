#!/bin/sh
# Layer 1, Intent: verify AGENTS.md first-message rule, pstack skills in sf-agent, and README Mermaid diagram.
set -eu
agents_file="${AGENTS_FILE:-AGENTS.md}"
readme_file="${README_FILE:-README.md}"
skills_dir="${PSTACK_SKILLS:-/opt/pstack/skills}"

if ! grep -qi "restate" "$agents_file" || ! grep -qi "smallest change" "$agents_file"; then
  echo "FAIL intent-rule: $agents_file missing restate-goal + smallest-change rule" >&2
  exit 1
fi
echo "PASS intent-rule ($agents_file)"

for skill in poteto-mode how in-your-own-words; do
  if [ ! -s "$skills_dir/$skill/SKILL.md" ]; then
    echo "FAIL pstack-skill: missing $skills_dir/$skill/SKILL.md" >&2
    exit 1
  fi
done
count=$(find "$skills_dir" -maxdepth 2 -name SKILL.md | wc -l | tr -d " ")
echo "PASS pstack-skills ($count skills in $skills_dir)"

if ! grep -q '```mermaid' "$readme_file"; then
  echo "FAIL mermaid-diagram: $readme_file missing mermaid block" >&2
  exit 1
fi
echo "PASS mermaid-diagram ($readme_file)"
echo "check-1: ALL PASS"
