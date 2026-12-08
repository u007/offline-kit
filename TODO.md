# TODO

Deferred from review of commit 64e5673 (per-owner discarded list, accountRefused, clearOfflineData).

- **Multi-tab tenant switch in `removeReadCopy()`** (src/kit.ts): it deletes read-copy stores without posting "wipe" to other tabs, unlike `clearReadCopy()`/`clearLocalData()`. Pre-existing behavior; only matters with multiple tabs open during a tenant switch. Add a wipe post (or document single-tab limitation) when a consumer reports it.
- **`resume()`/`discardWaiting()` clear `accountRefused` only when paused** (src/kit.ts): clear unconditionally to avoid a stale reason surviving an unexpected call.
- **Legacy null-owner entries never trimmed** (src/outbox-model.ts `prependDiscarded`): they accumulate on long-lived devices. Decide policy (migration? cap?) before changing; entries are never shown.
- **`readFor(ownerId)` filters the whole cache each call** (src/discarded-list.ts): memoize per owner if profiling shows it matters.
- **`clearLocalData()` `patchStatus` omits `accountRefused`** (src/kit.ts): relies on `stopSync()` ordering; add `accountRefused: null` for clarity.
- **Redundant `LocalStores` annotation + import ordering** (src/kit.ts): cosmetic; run import sorter.
- **`discardedEntryOf` four positional params** (src/outbox.ts): convert to options object when next field added.
- **Export `LocalStores`/`Removal` types?** (src/index.ts): only if a consumer asks.
- **Rename `discarded.read()` to `readAll()`** (src/discarded-list.ts): clarity; update two call sites.
- **Test gaps**: owner-mismatch snapshot filtering counts; `clearOfflineData` wipe-channel close on failure.
