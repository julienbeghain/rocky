# rocky

Product intent: a local tool that records the reasoning of agent sessions and links it to commits. It meshes with GitHub and team processes, and pushes nothing to GitHub. It serves personal and professional work.

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues on `julienbeghain/rocky`, through the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five roles, each label equal to its role name. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Running rocky by hand

The `rocky` binary writes the Claude Code config that `CLAUDE_CONFIG_DIR` or `HOME` names, and its store under `HOME`. Run it by hand only in a throwaway home: `env -i HOME="$(mktemp -d)" PATH="$PATH" rocky …`. Tests pass their own env and need nothing extra.
