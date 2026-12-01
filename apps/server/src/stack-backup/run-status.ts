/**
 * Stack backup run statuses (StackBackupRun.status / StackBackupPolicy.lastStatus):
 *
 * - `running`  in progress
 * - `success`  snapshot written, every source file read
 * - `partial`  snapshot written, but restic could not read some files (exit 3) —
 *              the snapshot is missing them (docs/stack-backup.md#partial-backups)
 * - `error`    no snapshot
 */

/** Statuses whose run left a snapshot behind. Use for "is there something to restore /
 *  did a backup run recently"; use `=== 'success'` only for "is it a clean restore point". */
export const SNAPSHOT_STATUSES: string[] = ['success', 'partial'];
