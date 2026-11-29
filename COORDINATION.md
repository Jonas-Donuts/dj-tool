# Working on DJ Tool from more than one Claude chat

Several chats build this app in parallel. To keep their work from colliding:

1. **`main` is the source of truth.** Never work directly on it. Every chat works on its own branch, named after its feature: `feature/library`, `feature/midi`, and so on.
2. **Start every session from the latest `main`.** Before building, the chat gets the current code (`git pull`, or the user uploads a fresh zip of `main`).
3. **Hand work back as a commit or a patch**, never as a loose zip. A chat without git access produces a `.patch` file made with `git format-patch` against the `main` commit it started from.
4. **Only the merge bumps the version.** Feature branches leave `version` in `package.json` and the README title alone. When a branch is merged into `main`, the next version number is chosen and tagged (`git tag v0.9.0`).
5. **Merge one branch at a time**, then rebase the others on the new `main` before they continue.
6. **One notes file.** `dj-tool-notes.md` in the Claude Project is updated after each merge, not by each branch on its own.

## Files most likely to clash
`src/main.ts` (all UI wiring), `src/style.css`, `src/engine.ts`, `README.md`. Keep new features in their own folder under `src/` and touch these files as little as possible.

## Branch log
| Branch | Started from | Status |
|---|---|---|
| feature/library | v0.8.0 | ready to merge: linked music folders, saved analysis and cues, saved stems, crates, smart crates, Prepare, history |
