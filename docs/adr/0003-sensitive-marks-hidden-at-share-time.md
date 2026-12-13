# Unredacted store, sensitive marks hidden at share time

rocky stores every transcript unredacted, and whole but for the agent's pictures (ADR 0004). At record time it detects secrets, personal data and client data and writes **Sensitive marks** beside the transcript; the owner or the agent can add marks by hand. Nothing is hidden until text leaves the store (a share, an export, the cloud adapter, or text sent to a model). Then the owner chooses per mark: secrets become `SECRET` by default, and personal and client data get consistent stand-ins such as `Client-1`, so the reasoning still reads. The local store has the same trust level as the agent's own transcripts, which already hold the same text in plaintext.

## Considered Options

- **Redact at capture, as Entire does when it writes a git object.** Rejected: Entire pushes its objects by default, rocky does not. Redaction at capture loses data for good, including text a regex flagged wrongly.
- **Plain `REDACTED` for every kind.** Rejected for personal and client data: readers can no longer tell one client from two.

## Consequences

- Detectors can improve later: rocky can scan old transcripts again and add marks.
- Entire's secret passes (MIT licence) are reused for detection; the copyright notice stays on copied code.
