# CLAUDE.md — SpecDOM Engineering Law

## 1. Think Before Coding
- State non-obvious assumptions and tradeoffs in 2–3 lines before editing files.
- Prefer deterministic algorithms (hashing, graph diffs, CDP Fetch interception) over extra LLM calls.
- If a requirement is ambiguous, check `SPEC.md` and `PLAN.md` first; never invent unrequested features.

## 2. Simplicity First (Zero Speculative Bloat)
- Write the minimum TypeScript required to satisfy the current task's interface and tests.
- No abstract factory hierarchies, dependency injection containers, or config frameworks for single-use code.
- No speculative `try/catch` blocks that swallow errors silently; fail loudly with typed errors at system boundaries only.
- Self-check before committing: if 200 lines can be written cleanly in 60, rewrite it.

## 3. Surgical Changes
- Every modified line must trace directly to the active task checkbox.
- Match existing ESM import style (`.js` extensions in TS imports), strict TypeScript types (`noImplicitAny`, `exactOptionalPropertyTypes`), and naming conventions.
- Never refactor unrelated files or delete working tests during a feature task.

## 4. Goal-Driven TDD Execution
- Strict loop for every task: Write failing test -> Run `pnpm test <file>` (confirm FAIL) -> Write minimal implementation -> Run `pnpm test <file>` (confirm PASS) -> Run `pnpm typecheck` -> `git commit`.
- Never claim a task is complete without pasting/checking actual command exit codes.
- Never fake, hardcode, or extrapolate benchmark numbers.
