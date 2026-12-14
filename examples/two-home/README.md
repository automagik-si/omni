# Two homes, one offline exchange

Run from this directory with a recent Rust toolchain. The example uses only
the standard library, synthetic people and fixed clock ticks. It takes no input.

```sh
cargo run --offline
cargo test --offline
```

A tries to reach B directly. B is offline, so A queues the note and later
finds a mailbox. A stops. B restarts, picks up the note and writes a human
reply. When A returns, B loses the direct acknowledgement. Watch the same
reply change from **Unconfirmed** to **Accepted** on retry while A sees it once.

| Sender sees | Evidence at that home |
| --- | --- |
| Queued here | Only a local outbox entry exists. |
| Stored for delivery | The mailbox confirmed storage. Its current contents and the pickup outcome remain unknown. |
| Unconfirmed | A direct attempt has no matching receipt yet. |
| Accepted | The recipient home confirmed the exact note. Human reading is unknown. |

The last two scenes show why this distinction matters. Revoking a grant
before pickup keeps the note out of B's inbox. Blocking after a direct
commit leaves B's copy intact but prevents A from collecting the receipt.

## What survives a simulated restart

Each home replays only its own event log. The mailbox retains a separate map
of opaque items, keyed by sender and sequence. It compares items for equality
and checks the destination. It removes an item only after the home commits
or deliberately refuses it. Losing the mailbox acknowledgement allows another
offer. Both routes recheck the current grant, deduplicate identical notes
and reject conflicting uses of an ID. Regranting creates a new generation,
so unblocking cannot revive old mail or restore access to earlier history.

The tests also model four policy choices.

- An agent thread permits only a human named by upfront opt-in. The reply shows the actual author.
- Work stays in the company environment unless that context has an explicit exception.
- During an ID outage existing authority lasts until expiry, local blocks take effect immediately and new grants fail.
- Room submissions wait for the host to recheck membership and assign order.

This is a single-process experiment with one correspondent per home. Names,
grants and time are trusted fixtures. Opaque means the generic mailbox has
no message-specific logic. Data stays in ordinary memory. Exiting the program
loses everything. There is no authentication, encryption, network transport,
durable storage, concurrent execution, agent runtime or public Omni contract.
