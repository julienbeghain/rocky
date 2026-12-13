# The agent's pictures are not stored

rocky leaves out of its copy of a transcript each picture that the agent took or opened, such as a screenshot, and writes a short note with its size in its place. The pictures the owner pastes are part of a prompt, so they are kept. No command of rocky reads a picture, and no detector can see a secret or a client's data in one, so it would leave the store with no Sensitive mark. In one month of sessions in a large private repo, the agent's pictures took 55 of 157 MB.

## Considered Options

- **Keep every picture.** Rejected: a third of the store, for data that nothing reads and no mark covers.
- **Keep each different picture once.** Rejected: it saves less, needs a second kind of file and a reference in the transcript, and leaves the pictures unscanned.
- **Leave out every picture.** Rejected: a prompt such as "make it look like this" loses its sense without its picture.

## Consequences

- The stored transcript is no longer the source byte for byte. It has the same lines, in the same order, so Turns and marks keep their places.
- A picture left out is gone once Claude Code deletes its own transcript, 30 days later by default.
- A picture that the owner names by its path counts as the agent's, because the agent opens it.
- Lines stored before this decision keep their pictures.
