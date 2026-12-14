use offline_recovery::{self as demo, Lab};
use std::path::Path;

fn lab() -> Lab {
    Lab::new(Path::new(env!("CARGO_BIN_EXE_offline-recovery")))
}

#[test]
fn pickup_after_mailbox_crash_without_sender() {
    demo::mailbox_restart(&lab());
}

#[test]
fn block_prevents_interrupted_pickup_from_committing() {
    demo::before_commit(&lab());
}

#[test]
fn retry_returns_original_position_after_inbox_advances() {
    demo::after_commit(&lab());
}

#[test]
fn blocked_replay_cannot_distinguish_accepted_from_unseen() {
    let lab = lab();
    demo::lost_confirmation(&lab);
    let submission = lab.send("sender", "queue 2 beta");
    let held = lab.send("mailbox", &submission);
    lab.send("sender", &held);
    let new = lab.send("mailbox", "pickup 2");
    assert_eq!(lab.send("recipient", &new), "unavailable");
    assert_eq!(lab.events("recipient"), "accepted 1 alpha\nblocked\n");
}

#[test]
fn disabled_mailbox_leaves_a_restartable_local_queue() {
    demo::disabled_mailbox(&lab());
}
