---
title: "One Owner per Channel Connection"
created: 2026-12-22
updated: 2026-12-23
tags: [deployment, operations, channels]
status: current
---

# One Owner per Channel Connection

A WhatsApp, Discord, Telegram (polling) or Slack Socket Mode connection must be open in one Omni process
only. A second socket on the same WhatsApp credential can corrupt the session and force a new pairing.
Before it opens such a connection, a process takes the instance's row in `instance_connection_leases`.
Webhook connections (Slack HTTP, Telegram webhook, and the channels that only receive webhooks) need no owner.

The protocol is described in `packages/api/src/connection-ownership/ownership.ts`.

## One process (the default)

Nothing to set. A restart takes its connections over at once, and a database outage does not close them.

**Stop the old process before you start the new one.** A second process on the same database takes the
connections before its own port opens. The older process closes a connection when it next asks the database,
at the latest after about 5 seconds, or at once when a WhatsApp session key it tries to save is refused, and
logs an error. Until then both can be open. From then until the new process is ready, requests that need a
connection fail in both.

## Upgrades with the Helm chart

The chart runs one replica and refuses to render more than one, or an autoscaler that could add one, unless
`config.OMNI_MULTI_COPY` is `experimental`. An empty `strategy.type` means:

- **Recreate** with one process: the old pod stops, then the new one starts. Omni is down in between, API and
  webhooks included. That is the time the old pod takes to stop (15 seconds at most), plus pulling the image,
  the migrations, the first attempt to connect every active instance, and 10 to 20 seconds of probes. A
  release that does not start stays down until you roll back.
- **RollingUpdate** with `experimental`: the new pod gets ready without connections and takes each one when
  the old pod hands it back.

There is no PodDisruptionBudget with one replica: it would block every node drain. A drain stops Omni for the
same time as an upgrade.

## Several processes

`OMNI_MULTI_COPY` has the same value in every process that shares the database:

| Value | Effect |
|-------|--------|
| unset or `false` | This process expects to be alone. |
| `experimental` | The processes share the connections. **Not safe yet**: Omni logs the open problems at every start. |
| `true` | Omni does not start, and prints the open problems. It will be accepted once they are fixed. |

With `experimental`:

- Each process opens two more database connections, used only for the leases.
- A stopped process hands its connections back; another one has them within about 5 seconds plus the time
  to connect. After a crash that is about 35 seconds.
- A process that cannot reach the database closes its connections after about 25 seconds, before
  another one may open them.
- When the clock of the database server is set back, replacing a crashed process takes up to about 70
  seconds. When it is set forward by more than about 25 seconds, two processes can have a connection open for
  up to 5 seconds; session keys are then accepted from the new one only.

## A request that reaches another process

It fails with this body:

```json
{"error": {"code": "CONNECTION_NOT_OWNED", "message": "…", "details": {"instanceId": "…", "retryable": true}}}
```

| `retryable` | Status | Meaning |
|-------------|--------|---------|
| `true` | 503 with `Retry-After: 1` | Refused before anything was sent. Trying again is safe. |
| `false` | 500 | The connection was lost while the request used it, or after an earlier part of the request was sent. Check what arrived before you try again, as with a timeout. |

`POST /instances` answers 201 also when the new instance could not be connected here. Connect it with
`POST /instances/{id}/connect`.

## Start and stop

- **Ready:** the port opens after the first attempt to connect every active instance. From then on
  `GET /api/v2/health` answers 200, or 503 when the database, NATS or the channel plugins have failed. It
  also answers 503 when dead letters pile up (50 pending, or one older than a day), which every process
  reports at once: do not restart or remove a process for that alone. It does not say who holds a connection.
- **Stop:** send SIGTERM. Omni closes the port, closes its connections and hands them back.
  Exit code 0 means that all of it was done. After 15 seconds it exits with code 1 whatever is left, and
  connections not handed back wait for the lease to run out. Allow at least 20 seconds before SIGKILL.
