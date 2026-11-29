# Walltalk completion: rollout and acceptance

Draft only. Do not merge or apply to production before acceptance. Existing reading data and shared MCP remain unchanged.

Apply cloud/walltalk-completion.sql once to a disposable database with the existing reading schema. The browser API adapter is cloud/walltalk-api.mjs; wire explicit completion and retry confirmation in Step 3. Existing records start with NULL completed_at, including old test records. No automatic historical completion or cleanup.

Design: all record insertions and completions serialize on one advisory transaction lock (single-owner project). Completion atomically sets timestamp and detaches image hashes; queue only images with no other record reference. The permanent private tombstone prevents delayed deletion retries from harming a later record referencing the same object key. Exact retired bytes cannot be registered again; recapture/re-encode instead. A previously completed identical record ID remains an idempotent retry and does not reopen it. Validate current legacy sync UX during Step 3. Queue rows are lightweight metadata, not image backups. Never SQL DELETE storage.objects; use Storage API. Confirm absence through Storage metadata; billing reconciliation is separate. A crash or partial failure leaves queue available for retry. A prior concurrent upload might leave an unreferenced retired object; pending lookup detects it on retry. Existing orphan objects are not automatically queued or deleted.

## Tests required before production

- Fresh migration and existing-data migration; no loss of reading history; compare counts and bytes.
- Owner direct session succeeds; anonymous, expired session, OAuth/MCP client, other user and arbitrary paths denied.
- Complete one and multiple records of one book; invalid IDs/mixed books fail atomically; retry is idempotent.
- Shared hash across two records: complete first retains object, complete second queues it. Completed records return stored_images=0 via existing lookup; image resolver cannot return detached hash.
- Test concurrent sync vs completion and upload vs deletion, duplicate IDs and retired hash reuse; no active reference to a deleted key. Test interrupted upload, retry and delayed duplicate delete.
- Test actual Storage API with synthetic JPEG; partial failure, lost response, repeated retry; verify physical object deletion and absent metadata; no other bucket affected.
- Confirm all old reading MCP tools, health and asset tools work; no new OAuth write capability.
- Test no-image records, usage totals, old data, Safari auth and sync performance; check no unexpected permissions or advisor regression.
- Existing unreferenced images require separate review/explicit cleanup; never assume they are abandoned.

Rollback: disable new UI first. Keep queue/tombstones and restrictions until all in-flight deletes have stopped; do not restore references to deleted images. Reverting a commit cannot recover a physically deleted JPEG. No production mutation during drafting.

Reference: https://supabase.com/docs/guides/storage/schema/design ; https://supabase.com/docs/guides/storage/security/access-control

## Step 3 UI

The owner screen now connects the adapter, defaults to unchecked completed records, confirms completion and queue cleanup explicitly, and displays actual reading bucket totals. Completion may retry a previously queued deletion for another book, explicitly disclosed in confirmation. Existing orphans are displayed but not deleted. Local IndexedDB and Photos are not deleted. Existing identical completed syncs are detected before image upload. Deploy database migration before frontend; old schema will not support new queries. Verify double clicks, book changes during loading/completion, logout, cancelled confirmation, stale prompt invalidation, >100 records, offline retries and iPhone layout in Step 4. Tests added, not executed yet.
