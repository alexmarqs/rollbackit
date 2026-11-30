<div align="center">

<img src="https://raw.githubusercontent.com/alexmarqs/rollbackit/main/.github/assets/rollbackit.png" width="220px" align="center" alt="rollbackit logo" />

<h1 align="center">rollbackit</h1>

<p align="center">Type-safe, zero-dependency, framework-agnostic rollback for multi-step operations in TypeScript & JavaScript.<br/>Register a rollback for each step; if anything fails, they run in reverse — automatically.</p>

<p align="center">
  <a href="https://github.com/alexmarqs/rollbackit/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/alexmarqs/rollbackit/ci.yml?branch=main&label=CI" alt="CI" /></a>
  <a href="https://opensource.org/licenses/MIT" target="_blank"><img height=20 src="https://img.shields.io/badge/License-MIT-yellow.svg" /></a>
  <a href="https://www.npmjs.com/package/rollbackit"><img src="https://img.shields.io/npm/v/rollbackit.svg" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/rollbackit"><img src="https://img.shields.io/badge/dependencies-0-brightgreen" alt="zero dependencies" /></a>
</p>

</div>

## Features

- 🪶 **Lightweight** — tiny footprint, **zero dependencies**.
- 🔒 **Type safe** — written in TypeScript, ships with full types.
- ↩️ **Reverse-order rollback** — compensating operations run newest-first (LIFO), the right order to unwind dependent steps.
- 🧩 **Two ergonomic APIs** — a `withRollback` scope that cleans up for you, or a `createRollback` instance you drive by hand.
- 🔗 **Action + rollback in one call** — `step()` runs a forward action and registers its compensation together, registering the rollback only if the action succeeds (and threading its result into the rollback).
- ⏱️ **Timeouts & cancellation** — set budgets for forward work, settling, and compensations. Rollback aborts active steps and compensates late successes.
- 🛟 **Failure-aware** — collect every rollback failure, or stop at the first; left-over operations are handed back so you can log or retry.
- 🪢 **Progressive commit** — `commit()` seals the current batch and stays open, so independent units of work can share one flow without sharing fate.
- 🌐 **Framework agnostic** — plain functions, no runtime lock-in. Works with any stack: Express, Fastify, Next.js, NestJS, serverless, or no framework at all.
- 📦 **ESM & CJS** — works in both module systems, Node 18+, and the browser.

## Install

```bash
npm install rollbackit
```

```bash
pnpm add rollbackit
```

```bash
yarn add rollbackit
```

```bash
bun add rollbackit
```

## Contents

- [Features](#features)
- [Install](#install)
- [Quick start](#quick-start)
- [When to use it](#when-to-use-it)
- [Usage](#usage)
  - [`withRollback` (recommended)](#withrollback-recommended)
  - [`createRollback` (manual control)](#createrollback-manual-control)
  - [Pairing a step with its rollback (`step`)](#pairing-a-step-with-its-rollback-step)
  - [Timeouts and cancellation](#timeouts-and-cancellation)
  - [Late and unfinished steps](#late-and-unfinished-steps)
  - [Committing early (point of no return)](#committing-early-point-of-no-return)
  - [Batches in one flow (progressive commit)](#batches-in-one-flow-progressive-commit)
- [API](#api)
- [Behavior notes](#behavior-notes)
- [Upgrading from v1](#upgrading-from-v1)
- [FAQ](#faq-for-humans-and-ai-agents)
- [Tech Stack](#tech-stack)
- [Contributing](#contributing)
- [License](#license)


## Quick start

```ts
import { withRollback } from "rollbackit";

const result = await withRollback(async (rb) => {
  const user = await db.createUser(data);
  rb.add("delete user", () => db.deleteUser(user.id)); // rollback for the step above

  await sendWelcomeEmail(user); // if this throws, "delete user" runs, then the error re-throws

  return user; // success → nothing is rolled back
});
```

That's the whole idea: **register a rollback right after each step**. On success, rollbacks are discarded; on failure, they run newest-first and the original error propagates.

Prefer to run the action and register its rollback in one call? Use [`step`](#pairing-a-step-with-its-rollback-step), which also unlocks per-step and lifecycle [timeouts](#timeouts-and-cancellation):

```ts
const user = await withRollback(
  async (rb) => rb.step(
    "create user",
    (signal) => db.createUser(data, { signal }),
    (user) => db.deleteUser(user.id),
    { timeout: 3_000 },
  ),
  { timeout: 5_000, totalTimeout: 10_000 },
);
```

## When to use it

**Use rollbackit when:**

- A sequence of side effects must be all-or-nothing, but they span systems a single database transaction can't cover (DB + object storage + search index + third-party APIs).
- You're implementing the **saga pattern** / **compensating transactions** in application code and don't want a full workflow engine.
- You want cleanup logic to live *next to* the step it reverses, instead of in a far-away `catch`.

**Reach for something else when:**

- Everything happens in **one database** — use a native DB transaction; it's atomic, this isn't.
- You only need to release local resources (file handles, sockets) — `try/finally` or `using` / `AsyncDisposableStack` may be enough.
- You need durable, crash-surviving orchestration with retries across restarts — use a real saga/workflow engine (Temporal, AWS Step Functions, etc.). rollbackit is in-memory and lives for the duration of one process.



## Usage

### `withRollback` (recommended)

Wraps your steps in a scope (see [Quick start](#quick-start) above). If the
callback succeeds, the scope commits registered work. If it
throws, the registered operations run automatically in reverse order before the
**original error is re-thrown**. Steps with no side effect to roll back simply don't
register an `add`.

Because the original error propagates, `withRollback` does not return the
rollback failures. Pass `onFailures` to observe them (log, alert, metrics):

```ts
await withRollback(
  async (rb) => {
    /* ... */
  },
  {
    onFailures: ({ failures, pending, unsettled }) =>
      logger.warn("rollback incomplete", { failures, pending, unsettled }),
  },
);
```

### `createRollback` (manual control)

When you need to drive the lifecycle yourself:

```ts
import { createRollback } from "rollbackit";

const rb = createRollback();

try {
  const created = await db.createUser(data);
  rb.add("delete user", () => db.deleteUser(created.id));

  await storage.createBucket(created.id);
  rb.add("delete bucket", () => storage.deleteBucket(created.id));

  rb.commit(); // all good — keep the changes
} catch (error) {
  const { failures } = await rb.rollback(); // roll back in reverse order
  if (failures.length) {
    logger.warn("rollback incomplete", failures); // operations that threw while rolling back
  }
  throw error;
}
```

### Pairing a step with its rollback (`step`)

`add` registers a rollback for work you've *already* done — which means you have to
get the ordering right by hand: do the thing, then register its compensation,
and never let an `add` slip in front of the action it reverses. `step` collapses
that into one call. It runs the forward action and **only registers the rollback if
the action resolves**, so a failed step never leaves a compensation pointing at
something that was never created.

```ts
const user = await rb.step(
  "create user", // names the step; appears in RollbackFailure if the rollback throws
  () => api.createUser(payload),
  (user) => api.deleteUser(user.id), // receives the result of the forward action
);
```

`step` returns the result of `run` and passes that value and an undo signal to
its compensation. If `run` rejects, the error propagates. If it succeeds after
cancellation, the library still has the result it needs for compensation.

A failing step, including one that exceeds its own `timeout`, only rejects that
`step` call. Rollback starts when the error leaves the `withRollback` callback.
Catch the error to keep the scope open and continue without the step.

### Timeouts and cancellation

`timeout` bounds the scope callback. When it expires, active steps are aborted
and rollback starts: it waits for steps still running, then runs the
compensations. `totalTimeout` bounds the whole lifecycle, from the start of the
callback to the end of cleanup. Without `totalTimeout` or `settleTimeout`,
rollback waits for a step that ignores its signal for as long as that step
takes.

> [!IMPORTANT]
> `totalTimeout` is a hard stop, not cleanup time. When it expires, rollback
> stops waiting for everything: steps still running are named in `unsettled`, a
> compensation in progress is recorded in `failures`, and compensations that
> have yet to start are returned in `pending`.
>
> Cleanup happens between `timeout` and `totalTimeout`, so set both, and keep
> `totalTimeout` below the limit of your environment (a serverless function
> timeout, for example). `totalTimeout` on its own leaves no time to clean up.
>
> Settling shares that window. Add a `settleTimeout` shorter than it, or a step
> that ignores its signal uses the whole window and no compensation runs. With
> `timeout` alone, rollback waits for such a step indefinitely.

```
0 ──────────── timeout ──────────── totalTimeout ──── environment limit
    callback     │   settle and undo      │   report and respond
```

```ts
await withRollback(
  async (rb, signal) => {
    const user = await rb.step(
      "create user",
      (stepSignal) => api.createUser(payload, { signal: stepSignal }),
      (user, undoSignal) => api.deleteUser(user.id, { signal: undoSignal }),
      { timeout: 5_000 },
    );
    await api.activate(user, { signal });
  },
  { timeout: 15_000, settleTimeout: 2_000, undoTimeout: 3_000, totalTimeout: 25_000 },
);
```

Rollback aborts the scope signal and every active step signal, then waits on
the original forward promises with `Promise.allSettled()` before unwinding.
Settling is unlimited by default. Use `settleTimeout: 0` to skip the wait or a
positive value to cap it. An undo timeout counts as a failure for
`stopOnFailure`. If the undo has started, its signal is aborted.
`undoTimeout: 0` records a timeout without invoking the undo.

Cancellation is cooperative. Pass the provided signal into I/O that can honor
it. A rejected request can still leave remote side effects, and an operation
that ignores cancellation may keep running after a timeout. Cleanup is
in-memory and is lost on process termination.

### Late and unfinished steps

A step can finish after its caller stopped waiting for it. Its result is
handled by when it arrives:

| The result arrives | What happens |
| --- | --- |
| While the scope is open | Its compensation is registered. |
| While the scope is open, after the step's own timeout | It is compensated at once, because the caller already saw the step fail. A failure is reported through `onFailures`. |
| During rollback, including settling | Its compensation joins the unwind and runs next. If the unwind stops first (`stopOnFailure` or `totalTimeout`), it is returned in `pending`. |
| After rollback returned or the scope closed | Nothing runs. The step is named in `unsettled` and recovery is up to the caller. |

Rollback settles a compensation for a timed-out step that is already running
before it unwinds, within `settleTimeout`. If settling stops first, that
compensation's signal is aborted and it is recorded in `failures`. It is not
part of the ordered unwind, so its failure does not trigger `stopOnFailure`.

If the shared deadline expires or `stopOnFailure` halts the unwind, known
unattempted compensations are returned in `pending` for caller-managed
recovery. An undo that ignores its timeout signal may keep running after the
next undo starts.

Await steps that should be committed on scope success. A step still running
when the scope succeeds is cancelled and reported through `onFailures` as
`unsettled`. A compensation already running for a timed-out step is awaited
before `withRollback` returns, within `undoTimeout` and `totalTimeout`.

### Committing early (point of no return)

`commit()` doesn't have to run at the end. Call it mid-flow at the **pivot** —
the step after which rolling back the earlier work would be wrong (money moved, an
event was published, an irreversible action happened). Everything registered so
far is sealed; a later failure rolls *forward* (retry, alert), never back.

```ts
const rb = createRollback();

try {
  const order = await db.createOrder(data);
  rb.add("delete order", () => db.deleteOrder(order.id));

  await inventory.reserve(order);
  rb.add("release stock", () => inventory.release(order));

  // Pivot: once the card is charged, we're committed to fulfilling —
  // rolling back the order now would be worse than the inconsistency.
  await payment.charge(order);
  rb.commit(); // seal everything; do not roll back from here

  // Post-pivot work. If this throws, rollback() is a no-op — handle it forward.
  await email.sendReceipt(order);

  return order;
} catch (error) {
  await rb.rollback(); // only rolls back if we threw *before* commit (before charging)
  throw error;
}
```

`commit()` seals everything registered *so far* and drops those rollbacks. Work you
register *after* it starts a fresh batch that's still reversible — see
[Batches in one flow](#batches-in-one-flow-progressive-commit) below.

### Batches in one flow (progressive commit)

`commit()` doesn't finalize the instance — it **seals the current batch** and
stays open. Each commit draws a line: a later `rollback()` only unwinds the
operations registered *since the last commit*. This lets independent units of
work share one flow without sharing fate — no nesting required.

```ts
const rb = createRollback();

// stage one — two side effects, rolled back together if this batch fails
async function stageOne() {
  const user = await db.createUser(data);
  rb.add("delete user", () => db.deleteUser(user.id));

  const bucket = await storage.createBucket(user.id);
  rb.add("delete bucket", () => storage.deleteBucket(bucket.id));
}

// stage two — an independent batch
async function stageTwo() {
  const sub = await billing.subscribe(plan);
  rb.add("cancel subscription", () => billing.cancel(sub.id));
}

try {
  await stageOne();
  rb.commit(); // stage one succeeded — seal it; its rollbacks are dropped

  await stageTwo(); // throws here? only stage two rolls back — stage one stays
  rb.commit();
} catch (error) {
  await rb.rollback(); // unwinds only the batch in progress
  throw error;
}
```

This works inside `withRollback` too — the `rb` it hands your callback is the
same instance, so committing mid-callback seals a batch and a later throw
unwinds only what came after it (on success `withRollback` commits the final
batch for you):

```ts
await withRollback(async (rb) => {
  await stageOne(rb);
  rb.commit(); // seal stage one — survives even if stage two throws

  await stageTwo(rb); // throws? only stage two rolls back, then re-throws
});
```

Reach for the manual `createRollback` form over nesting `withRollback` when the
batches are **sequential or data-driven** (a loop, a pipeline, N stages decided
at runtime): it keeps the flow flat and lets your control flow set the
boundaries. The trade-off is the point: once a batch is committed it's
permanent — `rollback()` never reaches past a `commit` line.

## API

### `createRollback(options?): Rollback`

Creates a manually controlled rollback instance. Pass `{ onFailures }` to
observe incomplete rollback and a failed compensation for a timed-out step.

| Member | Description |
| --- | --- |
| `add(description, undo, options?)` | Register `undo(signal: AbortSignal)`. Options are `stopOnFailure` and `undoTimeout`. |
| `step(description, run, undo, options?)` | Invoke `run(signal: AbortSignal)` and pair its result with `undo(result, signal: AbortSignal)`. Options are `timeout`, `stopOnFailure` and `undoTimeout`. |
| `commit()` | Seal the currently registered work and leave the instance open for the next batch. A step that is still running can register its result in the next batch. |
| `rollback(options?)` | Abort active steps, settle their forward promises, and unwind in reverse registration order. Accepts `stopOnFailure`, `settleTimeout` and `undoTimeout`. Returns a `RollbackResult`. Subsequent calls return an empty result. |

`add` and `step` reject further work with `RolledBackError` once rollback starts.
Pending operations expose `rollback(signal)` for caller-managed recovery.

| `RollbackResult` field | Description |
| --- | --- |
| `failures` | Compensation failures and timeouts as `{ description, error }` records. |
| `pending` | Unattempted compensations in registration order, with their rollback functions. |
| `unsettled` | Descriptions of steps whose forward promises were still pending when rollback returned. A result they produce later is not compensated. |

### `withRollback<T>(fn, options?): Promise<T>`

Runs `fn(rollback, signal)` within a scope. It commits on success or rolls
back and rethrows the original error. It accepts the manual rollback options
and adds the total budget, forward budget and failure observer.

| Timeout option | Applies to |
| --- | --- |
| `WithRollbackOptions.timeout` | Time allowed for the scope callback. |
| `WithRollbackOptions.totalTimeout` | Shared lifecycle budget for the callback, settling and rollback. |
| `RollbackOptions.settleTimeout` | Time allowed for tracked forward promises to settle. Zero skips settling. |
| `RollbackOptions.undoTimeout` | Default time allowed for each compensation. An operation can provide its own `undoTimeout`. |
| `StepOptions.timeout` | Time allowed for an individual forward step. |

Timeouts are in milliseconds and default to `undefined` for unlimited waiting.
Use finite values from 0 to 2,147,483,647, the maximum supported delay
for standard JavaScript timers.
Zero ends the timed phase immediately. `TimeoutError` exposes `timeout`
(the configured duration), `phase` (`forward`, `step`, `settle` or `undo`),
and `description` when a step or undo timed out. When settling times out,
steps still running are named in `unsettled`, and a compensation still running
for a timed-out step is recorded in `failures`.

Set `stopOnFailure` on the rollback or an individual compensation to halt the
ordered unwind after a failure. `onFailures(result)` receives any result with
failures, pending compensations or unsettled steps, including when the
compensation for a timed-out step fails. The lifecycle does not wait for it, so
an async observer may still be running when the scope settles. It may be async;
thrown errors and rejections are ignored.

## Behavior notes

- **Reverse order** — rollbacks run newest-first (LIFO), the correct order to unwind dependent steps.
- **Failures don't stop the sequence** — by default a throwing rollback operation is collected into `result.failures` and the remaining operations still run. Set `stopOnFailure: true` to halt at the first failure; the older, un-run operations are returned in `result.pending` (use this only when compensations are ordered dependencies). You can also set it per operation via `add(description, rollback, { stopOnFailure: true })` to halt only if that specific operation's rollback throws; the run-level flag, when `true`, halts on every failure regardless.
- **Commit seals, rollback finalizes** — `commit()` seals the current batch and keeps the instance open, so you can register a new batch after it (see [Batches in one flow](#batches-in-one-flow-progressive-commit)). Only `rollback()` finalizes the instance; `add` after a rollback throws `RolledBackError`. Repeat `commit`/`rollback` calls are safe no-ops.
- **Don't call `rollback()` from inside a step or a compensation** — rollback settles running steps first, so a step's `run`, or an undo, that awaits `rollback()` waits on itself and never finishes. Throw instead: inside `withRollback` the error rolls the scope back, and with `createRollback` the code that awaits the step can call `rollback()`. A `settleTimeout` bounds the wait if it happens anyway.
- **The original error always wins** — `withRollback` re-throws whatever `fn` threw, never a rollback error. Observe rollback failures via `onFailures` (or the returned `RollbackResult` with `createRollback`).

## Upgrading from v1

Code that only uses `add`, `commit` and `rollback` keeps working. The changes
are in `step`, timeouts and what `onFailures` receives.

| What changed in v2 | What to do |
| --- | --- |
| Rollback waits for steps that are still running, so their late results can be compensated. v1 did not wait. | If you set `timeout` alone, add `totalTimeout` or `settleTimeout`. Otherwise a step that ignores its signal keeps rollback waiting. See [Timeouts and cancellation](#timeouts-and-cancellation). |
| A step that succeeds after its timeout, or during rollback, is compensated. In v1 nothing was registered for it. | Make sure each step's undo is safe to run even though the `step` call rejected. |
| A step still running when the scope succeeds is cancelled and reported as `unsettled`. | Await every step you want committed. |
| `RollbackResult` has a third field, `unsettled`. | Add it wherever you build or compare a result by hand, in test fixtures for example. |
| `onFailures` is also called for results with only `pending` or `unsettled` entries, and when the compensation for a timed-out step fails. v1 called it only when `failures` was not empty. | Check all three lists in the hook, not only `failures`. |
| `TimeoutError` carries `timeout`, `phase` and `description`, and its message names the phase (`step "create user" timed out after 5000ms`). | Read the fields in place of matching the v1 message `operation timed out after …`. |
| Calling `rollback()` from inside a step's `run` or a compensation waits on itself. | Throw instead. See [Behavior notes](#behavior-notes). |

New and optional: `totalTimeout`, `settleTimeout` and `undoTimeout`, an
`AbortSignal` passed to every compensation, and `createRollback({ onFailures })`.

## FAQ (For humans and AI agents)

**When should I use `withRollback` vs `createRollback`?**
Prefer `withRollback` — it scopes the lifecycle for you (commit on success, roll back on throw) and is the right fit for ~90% of cases. Drop to `createRollback` when you need manual control over *when* to commit or roll back, or to inspect the `RollbackResult` directly.

**What happens if a rollback operation itself throws?**
It's recorded in `result.failures` and the remaining operations still run, so one bad rollback doesn't strand the rest. Set `stopOnFailure: true` to halt instead; whatever was left un-run comes back in `result.pending`.

**Is this a replacement for database transactions?**
No. If all your work is in one database, use a native transaction — it's truly atomic. rollbackit is for *distributed* side effects across systems that have no shared transaction (DB + storage + search + external APIs), where the only way to reverse a step is to run a compensating action.

**Does rollback run in parallel?**
No — operations roll back sequentially, newest-first, which is the safe default for dependent steps. If you have independent cleanups you want concurrent, compose them inside a single rollback function: `rb.add("cleanup", () => Promise.allSettled([a(), b()]))`.

**What if a step has nothing to roll back?**
Don't call `add`. Only register a rollback for steps that created a side effect worth reversing (pure reads, validation, etc. register nothing).

**Does it work with CommonJS / ESM / the browser?**
Yes to all — it ships both ESM and CJS builds with full type declarations, targets Node 18+, and has no Node-specific dependencies, so it runs in the browser too.

**Is it safe to call `rollback()` or `commit()` more than once?**
Yes. `commit()` is repeatable — each call seals the current batch and leaves the instance open for more (see [Batches in one flow](#batches-in-one-flow-progressive-commit)). `rollback()` finalizes the instance and subsequent calls are no-ops (returning an empty result). After a `rollback()`, `add()` throws and `step()` rejects with `RolledBackError`.

## Tech Stack

Built with tech/tools that I enjoy using:
- [TypeScript](https://www.typescriptlang.org/) - for type safety and developer experience.
- [Vitest](https://vitest.dev/) - for testing.
- [Biome](https://biomejs.dev/) - for linting and formatting.
- [Changesets](https://changesets.io/) - for versioning and publishing.
- [pnpm](https://pnpm.io/) - for package management.
- [GitHub Actions](https://github.com/features/actions) - for CI/CD.
- [Tsdown](https://tsdown.dev/) -  library bundler powered by Rolldown.
- [Lefthook](https://github.com/Arkweid/lefthook) - for pre-commit hooks.
- [CodeRabbit](https://coderabbit.ai/) - for PR-level GitHub code review.

## Contributing

Contributions are welcome! Please open an issue or pull request.

## License

[MIT](./LICENSE) © [Alexandre Marques](https://github.com/alexmarqs)
