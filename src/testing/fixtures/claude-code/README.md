# Claude Code fixtures

A Session trimmed from real Claude Code Transcripts of a personal project (Claude Code 2.1.3xx), for tests that must read Claude Code's own format rather than a model of it.

- `00000000-0000-4000-8000-000000000001.jsonl`: the main Transcript, 17 lines kept: an attachment, a `last-prompt` record, two typed prompts, a meta line, thinking, text, and Bash, Read, Agent, Write (create) and Edit calls with their results and `toolUseResult` patch records.
- `00000000-0000-4000-8000-000000000001/subagents/agent-afixture00000001.jsonl`: one Subagent run, 10 lines: its prompt, a meta line, thinking, a Write and an Edit, and one failed Edit taken from another Subagent run. Subagent run lines carry no `toolUseResult`, except on an error.
- `stop.json`, `session-end.json`: hook payloads in the shape Claude Code's hooks reference documents.

Every line keeps its record types, field names and nesting. Every free text, path, id, name, timestamp and secret-like value is a stand-in: text reads `Stand-in text N.`, ids are `00000000-0000-4000-8000-…`, `toolu_fixture…`, `msg_fixture…`, `req_fixture…`, timestamps are `2026-01-01T00:00:NN.000Z`, and each patch is `-hello`/`+goodbye`. Paths are placeholders that tests replace with temp folders: `__REPO__` (the session's folder, and the main Transcript's Edit and Write), `__SUBAGENT__` (the Subagent run's Edit and Write), `__FAILED__` (the failed Edit), `__READ__` (a Read) and `__TRANSCRIPT__` (the Transcript's path in a payload).
