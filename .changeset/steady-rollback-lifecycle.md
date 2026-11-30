---
"rollbackit": major
---

Make rollback cancel active steps, settle original forward promises, and compensate successes that arrive before rollback returns, or return them in `pending` when the unwind stops first. A result that arrives later is left alone and reported in `unsettled`. Add bounded settling and undo execution, cooperative cancellation signals for undos, structured timeout errors, and incomplete rollback reports.

`withRollback` keeps `timeout` as the budget for the scope callback and adds `totalTimeout` for the whole lifecycle, including settling and rollback. Settling is unlimited by default. Pass `settleTimeout: 0` to skip waiting or a positive value to bound it. If you relied on `timeout` alone in v1, add `settleTimeout` or `totalTimeout`: rollback now waits for a step that ignores its abort signal. A scope that succeeds waits for a compensation already running for a timed-out step. `RollbackResult` now includes unsettled step descriptions alongside failed and pending compensations.
