# Layer 4: Codebase (block it)

Status: built.

`check.sh` runs, in `app/`:

- `tsc -p app/tsconfig.json` with `strict`, `noUncheckedIndexedAccess`, unused locals and parameters.
- oxlint (`oxlintrc.json`): `useEffect` and `useLayoutEffect` imports from react are banned, plus `no-eval`, `no-explicit-any`, `rules-of-hooks`.
- dependency-cruiser (`dependency-cruiser.cjs`): no cycles; `shared` may not import `features` or `app`; a feature may not import another feature or the app shell.
- React Compiler through `babel-plugin-react-compiler` (`react-compiler-check.mjs`): fails on any `CompileError`. The Vite build also compiles with React Compiler (`react({ compiler: true })`, which needs `oxc-transform-react`).
- `vite build`.

`prove.sh` plants four mutants in temp copies: a `useEffect` import, `shared` importing a feature, a type error, and a component that mutates its props.

Run: `make check-4`, `make prove-4`.
