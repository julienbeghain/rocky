Your agent wakes up like Ryland Grace: no memory, a ship full of code. Rocky remembers why.

# rocky

rocky keeps the reasoning behind a repo's code: what coding agents were asked, what they decided and why. It runs on your machine, changes nothing in your repos and pushes nothing to GitHub. Terms follow [GLOSSARY.md](GLOSSARY.md); the big decisions are in [docs/adr/](docs/adr/).

## Install

Needs Node 24 and pnpm.

```sh
pnpm install
pnpm link --global   # puts `rocky` on your PATH
rocky install
rocky doctor
```

`rocky install` adds four hooks (SessionStart, Stop, PreCompact, SessionEnd) to the user-level settings of each Claude Code config folder in use, and to no repo's settings. Each hook runs `rocky hook <event>`. Running it again changes nothing. It keeps every hook and setting already there.

A config folder is in use when it is `~/.claude`, the folder `CLAUDE_CONFIG_DIR` names, or a `~/.claude-*` folder that holds a `settings.json`. A `settings.json` that is a symlink to another is handled once, through its target.

`rocky doctor` says "Fist my bump." when every hook is in place. Otherwise it names each missing hook, broken symlink or unreadable settings file, with its fix, and exits 1.

## Hooks

`rocky hook <event>` reads the hook payload from stdin. It does nothing with it yet. It always exits 0, so it never blocks the agent. Errors go to `~/.local/share/rocky/rocky.log`, without the payload, which can hold secrets.

## Develop

```sh
pnpm check   # typecheck, tests, fallow
```

The CLI enters through one function, `main(argv, { stdin, env, cwd })` in `src/main.ts`; `bin/rocky.ts` is a thin wrapper. Tests drive `main` against a temp HOME and temp git repos (`src/testing/harness.ts`). Every string rocky shows lives in `src/voice.ts`.
