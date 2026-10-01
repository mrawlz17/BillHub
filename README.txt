FlowMap v0.8.0

PURPOSE
-------
v0.8.0 improves everyday editing, history, recurring-item retirement, and undo behavior without changing Finance Engine 1.0.4 or rewriting existing financial records.

WHAT CHANGED
------------
- One-time Extra / Catch-up entries can now be renamed directly from their edit screen.
- Update Balance now opens with a blank field instead of pre-filling the current balance.
- Balance entry is whole-dollar, $10-step input. The finance engine itself remains cent-precise.
- Removed the Goals tab and all active goal-planning UI/handlers. Existing legacy goal records, if any, are left untouched in local data/backups rather than migrated or deleted.
- Renamed Reports to History. History now shows up to 40 recent activity entries plus Balance History.
- New activity entries describe the actual change (for example, date moved, amount changed, status changed, recurring source removed). Older stored activity is shown with clearer legacy labels where possible.
- Undo now supports up to 10 reversible actions in the current app session instead of only the most recent action.
- Recurring bills can be removed from Plan -> Bills & Income. Removal deactivates the recurring rule so future generated occurrences stop while historical records and already-materialized unresolved ledger items remain intact.
- Recurring income sources have the same safe Remove behavior.
- Settings copy now calls the minimum-balance control Cash Safety Floor and describes low-balance warnings only.

FINANCIAL DATA SAFETY
---------------------
- Finance Engine 1.0.4 is byte-for-byte unchanged from v0.7.9.
- Expected engine SHA-256: 75c0a089e6b4a1649927f2624fdae4e53ac18a06ef22558d18ae9cb1b15d6456
- No database migration.
- No schema change.
- No automatic financial-record rewrite.
- No balance-history rewrite.
- Forecast, recurrence, overdue, pending, spending-pool, reconciliation, and suppression calculations remain in the locked finance engine.
- Existing data remains in billhub-db / kv IndexedDB.

UNDO NOTE
---------
The 10-step undo journal is session-only. Reloading the app starts a new undo session. This avoids persisting rollback snapshots alongside financial data.

INSTALL
-------
For an existing FlowMap installation, upload all files from the v0.8.0 Update package. Do not reset or restore financial data for this update.
