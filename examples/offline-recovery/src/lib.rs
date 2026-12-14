//! Local driver. Only the driver observes more than one actor's files.
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::{self, Command, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
};

pub const BEFORE_COMMIT: i32 = 71;
pub const AFTER_COMMIT: i32 = 72;
pub const LOST_CONFIRMATION: i32 = 73;

pub struct Lab {
    exe: PathBuf,
    root: PathBuf,
}

impl Drop for Lab {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.root).expect("clean up scenario");
    }
}

impl Lab {
    pub fn new(exe: &Path) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let run = NEXT.fetch_add(1, Ordering::Relaxed);
        let root = env::temp_dir().join(format!("offline-recovery-{}-{run}", process::id()));
        fs::create_dir(&root).unwrap();
        for actor in ["sender", "mailbox", "recipient"] {
            fs::create_dir(root.join(actor)).unwrap();
        }
        Self {
            exe: exe.into(),
            root,
        }
    }

    pub fn events(&self, actor: &str) -> String {
        fs::read_to_string(self.root.join(actor).join("events")).unwrap()
    }

    fn child(&self, actor: &str, input: &str, fault: &str, expected: i32) -> String {
        let mut child = Command::new(&self.exe)
            .args([actor, fault])
            .current_dir(self.root.join(actor))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert_eq!(
            output.status.code(),
            Some(expected),
            "{actor} {input}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(output.stderr.is_empty(), "unexpected side output");
        if expected != 0 {
            assert!(output.stdout.is_empty(), "unexpected reply before exit");
            println!("  {actor} {fault} exited {expected} without reply");
        }
        String::from_utf8(output.stdout)
            .unwrap()
            .trim_end()
            .to_owned()
    }

    pub fn send(&self, actor: &str, input: &str) -> String {
        self.child(actor, input, "normal", 0)
    }

    fn stage(&self, queue: &str) {
        let submission = self.send("sender", queue);
        let held = self.send("mailbox", &submission);
        assert_eq!(self.send("sender", &held), "unconfirmed");
    }

    fn finish(&self, ack: &str) {
        let confirmation = self.send("mailbox", ack);
        let removal = self.send("sender", &confirmation);
        assert_eq!(self.send("mailbox", &removal), "removed");
    }

    fn blocked_retry(&self) {
        assert_eq!(self.send("recipient", "block"), "blocked");
        self.stage("retry 1");
        let retry = self.send("mailbox", "pickup 1");
        assert_eq!(self.send("recipient", &retry), "unavailable");
        assert_eq!(self.send("sender", "status 1"), "unconfirmed");
    }
}

pub const CHECKPOINTS: [fn(&Lab); 5] = [
    mailbox_restart,
    before_commit,
    after_commit,
    lost_confirmation,
    disabled_mailbox,
];

pub fn mailbox_restart(lab: &Lab) {
    println!("1. Mailbox restart with both peers stopped");
    let submission = lab.send("sender", "queue 1 alpha");
    lab.child("mailbox", &submission, "after-commit", AFTER_COMMIT);
    assert_eq!(lab.events("mailbox"), "stored 1 alpha\n");
    assert_eq!(lab.send("sender", "status 1"), "queued");
    let retry = lab.send("sender", "retry 1");
    assert_eq!(retry, submission);
    let held = lab.send("mailbox", &retry);
    assert_eq!(held, "held 1");
    assert_eq!(lab.events("mailbox"), "stored 1 alpha\n");
    assert_eq!(lab.send("sender", &held), "unconfirmed");
    assert_eq!(lab.events("sender"), "queued 1 alpha\nheld 1\n");
    assert!(!lab.root.join("recipient/events").exists());
    println!("  identical retry, stored count 1, sender exited 0 with held ID 1, inbox count 0");

    // Both peers are stopped when the mailbox restarts. Drop the offline reply.
    let item = lab.send("mailbox", "pickup 1");
    assert_eq!(lab.send("recipient", &item), "ack 1 1");
    assert_eq!(lab.events("recipient"), "accepted 1 alpha\n");
    println!("  sender offline, collected ID 1 at position 1, inbox count 1");

    assert_eq!(lab.send("sender", "status 1"), "unconfirmed");
    lab.stage("retry 1");
    let replay = lab.send("mailbox", "pickup 1");
    assert_eq!(replay, item);
    let ack = lab.send("recipient", &replay);
    assert_eq!(ack, "ack 1 1");
    lab.finish(&ack);
    assert_eq!(lab.send("sender", "status 1"), "confirmed 1 1");
    assert_eq!(lab.events("recipient"), "accepted 1 alpha\n");
    assert_eq!(lab.events("mailbox"), "stored 1 alpha\nremoved 1\n");
    assert_eq!(lab.send("mailbox", "pickup 1"), "empty");
    println!("  sender recovered position 1, inbox count 1, mailbox count 0");
}

pub fn before_commit(lab: &Lab) {
    println!("2. Permission revoked before retry");
    lab.stage("queue 1 alpha");
    let item = lab.send("mailbox", "pickup 1");
    lab.child("recipient", &item, "before-commit", BEFORE_COMMIT);
    lab.blocked_retry();
    assert_eq!(lab.events("recipient"), "blocked\n");
    println!("  unavailable, inbox count 0, sender unconfirmed");
}

pub fn after_commit(lab: &Lab) {
    println!("3. Commit survived, acknowledgment did not");
    lab.stage("queue 1 alpha");
    let item = lab.send("mailbox", "pickup 1");
    lab.child("recipient", &item, "after-commit", AFTER_COMMIT);
    assert_eq!(lab.events("recipient"), "accepted 1 alpha\n");
    assert_eq!(lab.send("sender", "status 1"), "unconfirmed");

    // Advance the inbox so assigning the current tail on retry would fail.
    lab.stage("queue 2 beta");
    let second = lab.send("mailbox", "pickup 2");
    let ack = lab.send("recipient", &second);
    assert_eq!(ack, "ack 2 2");
    lab.finish(&ack);
    let retry = lab.send("mailbox", "pickup 1");
    assert_eq!(retry, item);
    let ack = lab.send("recipient", &retry);
    assert_eq!(ack, "ack 1 1");
    lab.finish(&ack);
    assert_eq!(
        lab.events("recipient"),
        "accepted 1 alpha\naccepted 2 beta\n"
    );
    assert_eq!(lab.send("sender", "status 1"), "confirmed 1 1");
    println!("  ID 1 once at position 1, ID 2 at position 2, inbox count 2");
}

pub fn lost_confirmation(lab: &Lab) {
    println!("4. Confirmation lost, then sender blocked");
    lab.stage("queue 1 alpha");
    let item = lab.send("mailbox", "pickup 1");
    let ack = lab.send("recipient", &item);
    assert_eq!(ack, "ack 1 1");
    lab.child("mailbox", &ack, "lose-confirmation", LOST_CONFIRMATION);
    lab.blocked_retry();
    assert_eq!(lab.events("mailbox"), "stored 1 alpha\n");
    assert_eq!(lab.events("recipient"), "accepted 1 alpha\nblocked\n");
    assert_eq!(lab.events("sender"), "queued 1 alpha\nheld 1\n");
    println!("  unavailable, inbox count 1, sender unconfirmed, no receipt or history returned");
}

pub fn disabled_mailbox(lab: &Lab) {
    println!("5. Mailbox disabled");
    assert_eq!(lab.send("mailbox", "disable"), "disabled");
    lab.child("sender", "queue 1 alpha", "after-commit", AFTER_COMMIT);
    let submission = lab.send("sender", "retry 1");
    assert_eq!(submission, "submit 1 alpha");
    assert_eq!(lab.send("mailbox", &submission), "unavailable");
    let retry = lab.send("sender", "retry 1");
    assert_eq!(retry, submission);
    assert_eq!(lab.send("mailbox", &retry), "unavailable");
    assert_eq!(lab.send("sender", "status 1"), "queued");
    assert_eq!(lab.events("sender"), "queued 1 alpha\n");
    assert_eq!(lab.events("mailbox"), "disabled\n");
    assert!(!lab.root.join("recipient/events").exists());
    println!("  ID 1 still queued after restart, queue count 1, mailbox and inbox counts 0");
}
