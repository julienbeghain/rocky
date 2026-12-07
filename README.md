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

## Watching

At the first session in a repo, the agent asks you once: "Watch human-hum, question?" Answer it, or from a terminal:

```sh
rocky watch [<repo folder>]    # "You sleep. I watch. (human-hum)"
rocky ignore [<repo folder>]   # never asked again
```

The folder defaults to the current one. With no answer, the question comes again at the next session in that repo. One answer covers every clone and worktree of the repo.

## Store

Each repo's store is `~/.local/share/rocky/blip-a/<root-sha>/`, named by the repo's root commit (the oldest, if it has several), so a re-clone, a worktree or a renamed remote finds the same store. `repo.json` holds the display name (the remote URL's last part, or the folder name), the remote URL and your watch answer. A repo with no commits is stored under `folder-<hash>/`, with its folder in `repo.json`; the next time rocky looks at the repo after its first commit, it moves the store to `<root-sha>/`.

## Hooks

`rocky hook <event>` reads the hook payload from stdin. At SessionStart in a repo with no answer, it prints context that tells the agent to ask the watch question; it does nothing else with the payload yet. It always exits 0, so it never blocks the agent. Errors go to `~/.local/share/rocky/rocky.log`, without the payload, which can hold secrets.

## Develop

```sh
pnpm check   # typecheck, tests, fallow
```

The CLI enters through one function, `main(argv, { stdin, env, cwd })` in `src/main.ts`; `bin/rocky.ts` is a thin wrapper. Tests drive `main` against a temp HOME and temp git repos (`src/testing/harness.ts`). Every string rocky shows lives in `src/voice.ts`.
