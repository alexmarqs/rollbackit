# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

**rollbackit** is a tiny, zero-dependency, type-safe library that makes multi-step operations all-or-nothing. You register an *undo* next to each step; if a later step throws, the undos run in reverse order (LIFO) automatically. It's the saga / compensating-transaction pattern as a single in-memory helper — not a workflow engine. Ships both ESM and CJS, targets Node 18+, and runs in the browser.

Keep the API minimal — cut features before adding them, and benchmark proposed additions against the platform's `AsyncDisposableStack` to justify their existence.

## Commands

- `pnpm test` — run tests once (Vitest). `pnpm test:watch` for watch mode.
- A single test: `pnpm exec vitest run -t "<test name>"` (or pass a file path). There is no Vitest config file; defaults apply.
- `pnpm typecheck` — `tsc --noEmit` (the source of truth for types; the build delegates `.d.ts` generation to tsdown).
- `pnpm check` — Biome lint + format with `--write` (autofix). `pnpm check:ci` for the read-only CI variant.
- `pnpm build` — bundle with tsdown to `dist/` (ESM + CJS + types, `publint`-validated). `pnpm dev` for watch.
- Releases use Changesets: `pnpm release` (version) and `pnpm release:publish`.

Use **pnpm** (declared `packageManager`). A Lefthook `pre-commit` hook runs `biome check --write` on staged files. Biome uses **tabs** and **double quotes** — match that.

## Architecture

The entire library is a handful of small files — `src/lib/` (`operations.ts`, `helpers.ts`, `timeouts.ts`, `errors.ts`) plus `src/types.ts` — re-exported through `src/index.ts`. There are two public entry points built on one core:

- **`createRollbackScope()`** (`operations.ts`) is the engine. It closes over a mutable `ops: RollbackOperation[]` array, an `inFlight` map of running steps (each with its `AbortController`), and a `state` of `"open" | "rollingBack" | "closed"`. `createRollback()` returns its `instance` (`add`/`step`/`commit`/`rollback`).
- **`withRollback(fn, options?)`** (`helpers.ts`) is the scoped, recommended API. It creates a scope, runs `fn(rb, signal)`, calls `finish()` on success (commit, close, and wait for any late undo already running), and on throw or timeout calls `rollback()` then **re-throws the original error**. Because the original error always propagates, incomplete rollback is observed via the `onFailures` hook, never returned.
- **`wait(task, limit, phase, controller?, description?)`** (`timeouts.ts`) is the one timing primitive. It bounds every phase (`forward`, `step`, `settle`, `undo`): it rejects with `TimeoutError` and aborts the controller when the deadline passes, and rejects with the abort reason when the controller is aborted from outside. The deadline is authoritative in both directions: a task that settles after it has passed still yields `TimeoutError`, and when the timer fires it pulls the deadline back to now, so every phase sharing it agrees through `expired()` that it has passed. Node's timer clock can lag `performance.now()`, and fake timers may not fake it at all; never make `performance.now()` the sole authority, or a timeout can never fire under fake timers.

### Invariants that drive the design

1. **`commit()` seals a *batch*, it does not finalize the instance.** It clears the ops array (`ops.length = 0`) and leaves the instance open. Registering after a commit is *allowed* and starts a fresh batch — a later `rollback()` only unwinds operations added since the most recent commit. This is the "progressive commit" feature; don't regress it into a one-shot finalize.
2. **`rollback()` finalizes.** It moves `state` to `"rollingBack"`, aborts every in-flight step and the scope signal, **settles** the in-flight steps (waits on their original promises, bounded by `settleTimeout` and `totalTimeout`), unwinds, then sets `"closed"`. After rollback starts, `add()` throws and `step()` rejects with `RolledBackError`; repeat `rollback()`/`commit()` calls are safe no-ops.
3. **Rollback runs newest-first, sequentially, and is failure-tolerant by default.** The unwind pops `ops`, collecting throwing or timed-out operations into `result.failures` and continuing. A run-level `stopOnFailure: true`, or the per-operation flag on the failing operation, halts it and returns the un-run operations in `result.pending` (registration order), including late step results that joined the unwind before it stopped. Never parallelize the loop; concurrency is the caller's job inside a single `add`.
4. **Nothing is undone once the scope has closed.** A step result is handled by when it arrives (see the table in the README): registered while open; undone at once while open if the step's own timeout already fired (the caller saw it fail); pushed onto `ops` to join the unwind while rolling back; dropped once closed, with the step named in `unsettled`. The success path follows the same rule: `finish()` awaits an undo already running for a timed-out step (`undo` on its `inFlight` entry), while forward steps still running are cancelled and named in `unsettled`. When rollback's settling stops first, it aborts such an undo's signal and records it in `failures` (`abandoned`), and a late undo that fails while rolling back joins the rollback result instead of a separate report. Calling `rollback()` from inside a step's `run` or a compensation deadlocks by design (settling waits on the caller); it is documented, not detected — detecting it would need `AsyncLocalStorage`, which breaks the browser/zero-dependency target. Do not reintroduce background compensation after `rollback()` returns — on platforms that freeze after responding (AWS Lambda) it runs late or with stale clients.

### `step` and timeouts

`step(description, run, rollback, options?)` runs the forward action and registers its compensation **only if `run` resolves** (threading `run`'s result into the rollback), so a failed step never leaves a compensation pointing at something that was never created. The step's `tracked` promise stays in `inFlight` until the result is registered or, after the step's own timeout, undone — which is what lets rollback settle it before unwinding.

Timeouts, all in milliseconds and all defaulting to unlimited:

- `WithRollbackOptions.timeout` — the scope callback (same meaning as v1).
- `WithRollbackOptions.totalTimeout` — the whole lifecycle: callback, settling and unwind. It is created once (`overall`) and combined with each phase limit via `earlier()`. When it expires, compensations that have not started are returned in `pending`, not run.
- `RollbackOptions.settleTimeout` — waiting for in-flight steps; `0` skips settling.
- `RollbackOptions.undoTimeout` — each compensation, overridable per operation.
- `StepOptions.timeout` — one forward step.

Timeout values are **not validated** (a deliberate choice): callers supply finite values within the timer range (0 to 2,147,483,647). Cancellation is cooperative — signals are best-effort, the `wait` race is the unconditional bound.

### Errors

`RollbackError` (base) prefixes all messages with `[rollbackit]` and sets `name` to the concrete subclass via `new.target` so `instanceof` and stack traces report correctly. Two subclasses: `RolledBackError` (registering after `rollback`) and `TimeoutError` (carries `timeout`, `phase` and, for a step or undo, `description`). Add new error types as `RollbackError` subclasses, not bare `Error`s.

### Types

`types.ts` holds all public types and the canonical JSDoc — `Rollback`, `RollbackResult` (`failures`, `pending`, `unsettled`), `RollbackOptions`, `WithRollbackOptions`, etc. The JSDoc here is user-facing documentation; keep it in sync with `README.md` behavior notes when you change semantics.

## Conventions

- `verbatimModuleSyntax` is on — use `import type` for type-only imports.
- `strict` and `noUnusedLocals` are enabled.
- The README is the detailed spec (problem framing, usage patterns, API tables, behavior notes, FAQ). When changing observable behavior, update both the JSDoc in `types.ts` and the README.
