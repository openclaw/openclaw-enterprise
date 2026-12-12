# Platform repository transactions

The memory and PostgreSQL implementations of `PlatformStateStore` bind every
repository handle to one `read` or `transact` callback. The controller can save a resource change and queue the corresponding operation for the worker in one business transaction. Audit observations are staged separately for background delivery.

## Caller contract

Await repository results inside the callback. Once the callback settles, its
handles reject new calls. The owner waits for complete operations accepted
before that point, including internal asynchronous lookups, before committing
or rolling back. Draining does not make an unobserved operation failure a
successful result; callers must await and handle those results.

A `read` callback receives a frozen projection containing only read methods.
It does not expose mutation or row-lock methods at runtime. Repository results
are immutable copies. Retaining a read view or unit of work after the callback
does not extend its lifetime; start a new callback to read or change state.

## Ownership and atomicity

One owner controls each transaction. Resource writes and queued controller work commit together. A failed callback rolls them back, discards staged observations, and closes its handles. After successful publication or acknowledged COMMIT, the store attempts background audit delivery; its failure cannot undo the business transaction.

PostgreSQL repositories, transaction queries, and the worker's queue use the
same borrowed client. Only the state owner begins, commits, rolls back, and
releases that client. Accepted operations finish before release, and escaped
queue or query handles cannot access it afterward. An uncertain commit outcome
continues to suppress unsafe controller compensation.

The `authenticationStates` repository stores [browser OAuth connection attempts](../flows/connection-templates.md#3-authorize-the-account-in-the-browser) and [device login](../flows/credential-source-lifecycle.md#device-authorization-and-configuration) in one PostgreSQL table. It creates typed states, consumes a matching browser attempt once, updates device progress by version, and settles expired attempts. Human sign-in attempts remain under the separate human-authentication owner.

These are persistence boundaries; they do not authorize a resource operation.
The controller and worker still enforce the caller's exact resource authority.

See [PostgreSQL testing](../testing/postgresql.md) for contributor setup and
[controller reconciliation](controller.md) for worker behavior.
