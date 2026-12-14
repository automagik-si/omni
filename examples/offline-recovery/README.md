# Offline recovery across local processes

This standalone Rust experiment for #1950 exercises one synthetic sender, an
optional mailbox and one recipient. It uses only the standard library. Run from
the repository root with a local Rust toolchain, rustfmt and Clippy installed.

```sh
cd examples/offline-recovery
export CARGO_NET_OFFLINE=true
cargo run --offline --locked --quiet
cargo fmt --all -- --check
cargo test --offline --locked
cargo clippy --offline --locked --all-targets -- -D warnings
```

On a shared host, prefix each Cargo command with `"$OMNI_GATE_WRAPPER"` after
setting it to the local gate script. To see the test traces in order, append
`-- --nocapture --test-threads=1` to the test command.

## What to look for

The demo runs the same assertions as the five integration scenarios. It prints
the driver's observations, including private inbox counts. The sender only
gets protocol replies. Positions start at 1.

| Checkpoint | Child exit without a reply | Observed recovery |
| --- | --- | --- |
| 1. Restart with both peers stopped | Mailbox 72 after storing ID 1 | Identical resubmission gets `held 1`. One item is stored and the inbox is empty. The sender exits 0. The restarted mailbox serves the recipient while the sender stays offline. The first reply is dropped. Later replay confirms position 1, with one inbox entry and zero pending mailbox items. |
| 2. Block before retry | Recipient 71 before appending | A fresh process records the block. Retry returns `unavailable`. The inbox stays empty. |
| 3. Retry after commit | Recipient 72 after appending and before replying | ID 2 takes position 2. Replaying ID 1 still returns position 1. The log contains each ID once. |
| 4. Lose confirmation, then block | Mailbox 73 before forwarding the recipient reply | The inbox retains ID 1. The sender stays unconfirmed. Both a replay and an unseen item get only `unavailable` in the integration test. |
| 5. Disable the mailbox | Sender 72 after queueing | Two attempts from fresh sender processes produce the same submission. One queued item survives, with zero stored or accepted items. |

## State and transfers

The driver creates separate temporary working directories for each scenario's
sender, mailbox and recipient. Every command runs in a fresh child of the same
executable. It reads only its local `events` file and one command on stdin.
The driver waits for exit, checks the code and passes replies from stdout to
the next child. It also inspects the files for assertions and removes the
scenario directory on normal completion.

The sender supplies a stable ID with a synthetic body. Reusing the ID with a
different body fails. Pickup leaves the stored item pending. The recipient
checks its current block event **before** looking up duplicates. A single
`accepted` event records the item and fixes its position by append order.
The mailbox relays the acknowledgment without caching it. After recording
confirmation the sender requests logical removal from the mailbox.

| Sender status | Evidence on sender disk |
| --- | --- |
| `queued` | Local copy only. Storage elsewhere is unknown if the mailbox reply was lost. |
| `unconfirmed` | A `held` reply proves mailbox custody. Recipient acceptance remains unknown, including after a blocked retry. |
| `confirmed ID POSITION` | The sender recorded a recipient acknowledgment for that ID and position. This says nothing about a human reading it. |

## Limits

Faults call `std::process::exit` in real children, skipping Rust stack cleanup.
Writes finish with `sync_all` before the post-commit exits. The host and
filesystem stay up. These checks cover selected process exits only. They do
not establish power-loss durability, recovery from torn writes, concurrent
writer safety or recovery at every step of acknowledgment and removal.

One trusted driver schedules all transfers. Separate directories provide no
OS isolation. IDs, bodies, permission changes and acknowledgments are local
fixtures in plaintext. The block applies to the sole sender. Removal leaves
the original event on disk. There is no authentication, encryption, network
transport, automatic retry service, database or production integration.
