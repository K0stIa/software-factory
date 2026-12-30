# Layer 5: Cleanup

Status: built.

- ast-grep (`sgconfig.yml`, `rules/no-timers.yml`): `setInterval` and `setTimeout` are banned under `app/src`, the timer example from the post.
- knip (`knip.json`): unused files, exports and dependencies. The tool binaries are named in `package.json` scripts so knip counts them as used.

`prove.sh` plants four mutants in temp copies: a `setInterval`, an unused file, an unused export, and an unused dependency.

Run: `make check-5`, `make prove-5`.
