# Snippet for an app's CLAUDE.md or AGENTS.md

Paste the block below into the app's own `CLAUDE.md` or `AGENTS.md`. Replace the path if the kit lives somewhere else.

```markdown
## Offline data (@mercstudio/offline-kit)

This app reads and writes offline through `@mercstudio/offline-kit`. Before you touch offline code, read
`node_modules/@mercstudio/offline-kit/AGENTS.md`, and follow it.

- Writes go through `kit.queueChange(name, apply)`. Never call a state-changing server function from a screen.
- Every state-changing server function takes `idempotencyKey` and `deviceAt`, and runs inside `applyIdempotent`.
- Bump `schemaVersion` when a collection's row shape changes. Handle `kit.collections === null`.
- Pass a stable `ownerId` to `start()`. On sign-out with changes waiting, call `kit.clearReadCopy()`; call `clearLocalData()`
  only with nothing waiting (and `status.ownerMismatch === null`), or after the user chose to discard. On a sign-in page with no kit running, use `clearOfflineData(appId)`. Do not cache `/api/*` or `/_serverFn/*` offline.
- Handle `owner-mismatch`, `queue-failed`, `account-refused` and `session-expired` (call `kit.resume()` after sign-in).
- Do not queue approvals, money, stock, lock-holding edits, permissions or external sends. See the decision table in AGENTS.md.
- A versioned collection's refused change is a held conflict. Only a person's choice resolves it, through `kit.conflicts.resolve`.
- Verify offline changes in a production build in Chrome, using the checklist in `docs/ARCHITECTURE.md` of the kit.
```
