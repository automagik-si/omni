---
title: "One Owner per Channel Connection"
created: 2026-12-22
updated: 2026-12-22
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

If a second process starts on the same database, as in a rolling update, it takes the connections, and the
older process closes them within about 5 seconds and logs an error. For those seconds both can be open, so
stop the old process first where you can. Two processes left side by side like this are a mistake: requests
that need a connection fail in the older one.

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

## A request that reaches another process

It fails with HTTP 503, `Retry-After: 1` and this body:

```json
{"error": {"code": "CONNECTION_NOT_OWNED", "message": "…", "details": {"instanceId": "…", "retryable": true}}}
```

A process that does not hold the connection refuses before it sends anything, so trying again is safe. The
exception is a connection that moves while a call is running: part of that call may already have gone out,
as with a timeout.

## Start and stop

- **Ready:** the port opens after the first attempt to connect every active instance. From then on
  `GET /api/v2/health` answers 200, or 503 when the database, NATS or the channel plugins have failed. It
  also answers 503 when dead letters pile up (50 pending, or one older than a day), which every process
  reports at once: do not restart or remove a process for that alone. It does not say who holds a connection.
- **Stop:** send SIGTERM. Omni closes the port, closes its connections and hands them back.
  Exit code 0 means that all of it was done. After 15 seconds it exits with code 1 whatever is left, and
  connections not handed back wait for the lease to run out. Allow at least 20 seconds before SIGKILL.
