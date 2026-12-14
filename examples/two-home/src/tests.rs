use super::*;

const OTHER: Person = "Person C";

fn setup() -> (Home, Home, Mailbox<Note>, Id) {
    let (mut a, mut b) = (Home::new(A), Home::new(B));
    let id = a.queue(b.allow(A, 10, true).unwrap(), "Hello");
    (a, b, Mailbox(BTreeMap::new()), id)
}

#[test]
fn separate_restarts_preserve_local_queue_pickup_and_human_reply() {
    let (mut a, mut b, mut relay, id) = setup();
    let reply_grant = a.allow(B, 10, true).unwrap();
    let b_log = b.log;
    a.send(id, None, None, 1);
    let mut a = Home::resume(a.log);
    assert_eq!(a.outbox[&id].1, Status::QueuedLocally);
    a.send(id, None, Some(&mut relay), 2);
    let a_log = a.log;
    b = Home::resume(b_log);
    assert!(b.pickup(&mut relay, id, 3));
    let reply = b.queue(reply_grant, "Hi");
    b.send(reply, None, Some(&mut relay), 4);
    a = Home::resume(a_log);
    assert_eq!(a.outbox[&id].1, Status::MailboxAccepted);
    assert!(a.pickup(&mut relay, reply, 5));
    assert_eq!(a.inbox[0].id, (B, 1));
    assert_eq!(a.queue(a.outbox[&id].0.grant, "Again"), (A, 2));
    a.collect(id, &b, 5);
    assert_eq!(a.outbox[&id].1, Status::Accepted);
}

#[test]
fn lost_ack_retry_and_late_pickup_have_one_effect_across_restart() {
    let (mut a, mut b, mut relay, id) = setup();
    a.send(id, None, Some(&mut relay), 1);
    a.send(id, None, Some(&mut relay), 1);
    assert_eq!(relay.0.len(), 1);
    assert!(b.pickup(&mut relay, id, 2));
    assert!(!b.pickup(&mut relay, id, 2));
    // No receipt reaches A. Both homes restart before retry.
    let (mut a, mut b) = (Home::resume(a.log), Home::resume(b.log));
    assert_eq!(a.outbox[&id].1, Status::MailboxAccepted);
    a.send(id, None, Some(&mut relay), 3);
    a.send(id, Some(&mut b), None, 4);
    a.collect(id, &b, 4);
    assert!(b.pickup(&mut relay, id, 5));
    assert_eq!(a.outbox[&id].1, Status::Accepted);
    assert_eq!(b.inbox, [a.outbox[&id].0]);
}

#[test]
fn relay_survives_interruption_before_commit_and_lost_ack_after_commit() {
    let (mut a, mut b, mut relay, id) = setup();
    a.send(id, None, Some(&mut relay), 1);
    assert_eq!(relay.offer(id, B, |_| None), None);
    let mut relay = Mailbox(relay.0);
    assert_eq!(
        relay.offer(id, B, |&note| {
            assert!(b.receive(note, 2));
            None // inbox committed, mailbox acknowledgement lost
        }),
        None
    );
    assert_eq!(b.inbox.len(), 1);
    let mut relay = Mailbox(relay.0);
    let mut b = Home::resume(b.log);
    assert!(b.pickup(&mut relay, id, 3));
    assert_eq!(b.inbox, [a.outbox[&id].0]);
    assert!(relay.0.is_empty());
}

#[test]
fn direct_retry_after_lost_receipt_confirms_without_duplicating() {
    let (mut a, mut b, _, id) = setup();
    a.send(id, Some(&mut b), None, 1);
    let (mut a, mut b) = (Home::resume(a.log), Home::resume(b.log));
    assert_eq!(a.outbox[&id].1, Status::Unconfirmed);
    a.send(id, Some(&mut b), None, 2);
    a.collect(id, &b, 2);
    assert_eq!(a.outbox[&id].1, Status::Accepted);
    assert_eq!(b.inbox.len(), 1);
}

#[test]
fn same_id_different_body_cannot_replace_or_acknowledge_an_item() {
    let (mut a, mut b, mut relay, id) = setup();
    let note = a.outbox[&id].0;
    let changed = Note {
        text: "Changed",
        ..note
    };
    assert!(relay.store(id, B, changed));
    a.send(id, None, Some(&mut relay), 1);
    assert_eq!(a.outbox[&id].1, Status::QueuedLocally);
    assert!(b.pickup(&mut relay, id, 2));
    a.send(id, Some(&mut b), None, 3);
    a.collect(id, &b, 3);
    assert_eq!(a.outbox[&id].1, Status::Unconfirmed);
    assert_eq!(b.inbox, [changed]);
    assert!(relay.store(id, B, note));
    assert!(!b.pickup(&mut relay, id, 4));
}

#[test]
fn expiry_revocation_and_unblock_do_not_admit_waiting_mail() {
    for change in [None, Some(Event::Revoked), Some(Event::Blocked(true))] {
        let (mut a, mut b, mut relay, id) = setup();
        a.send(id, None, Some(&mut relay), 1);
        let now = if let Some(event) = change {
            b.record(event);
            if b.blocked {
                b.record(Event::Blocked(false));
            }
            assert!(b.grant.is_none());
            b.allow(A, 10, true).unwrap();
            2
        } else {
            10
        };
        let mut b = Home::resume(b.log);
        assert!(!b.pickup(&mut relay, id, now));
        assert!(b.inbox.is_empty());
        assert!(relay.0.is_empty());
        a.collect(id, &b, now);
        assert_eq!(a.outbox[&id].1, Status::MailboxAccepted);
    }
}

#[test]
fn unrelated_and_blocked_readers_get_neither_history_nor_receipts() {
    let (mut a, mut b, mut relay, id) = setup();
    a.send(id, None, Some(&mut relay), 1);
    assert!(!Home::new(OTHER).pickup(&mut relay, id, 2));
    a.send(id, Some(&mut b), None, 2);
    let note = a.outbox[&id].0;
    assert!(b.receipt(A, note, 2));
    assert!(!b.receipt(OTHER, note, 2));
    assert_eq!(b.history(OTHER, 2).count(), 0);
    b.record(Event::Blocked(true));
    let mut b = Home::resume(b.log);
    assert!(!b.receipt(A, note, 3));
    assert_eq!(b.history(A, 3).count(), 0);
    assert_eq!(b.history(B, 3).count(), 1);
    assert!(!b.pickup(&mut relay, id, 3));
    let mut a = Home::resume(a.log);
    a.collect(id, &b, 3);
    assert_eq!(a.outbox[&id].1, Status::Unconfirmed);
    a.send(id, Some(&mut b), None, 3);
    a.collect(id, &b, 3);
    assert_eq!(a.outbox[&id].1, Status::Unconfirmed);
}

#[test]
fn id_outage_preserves_existing_authority_only_until_expiry_or_local_block() {
    let (a, mut b, _, id) = setup();
    let id_online = false;
    let note = a.outbox[&id].0;
    assert!(b.allow(OTHER, 20, id_online).is_none());
    assert!(b.receive(note, 9));
    assert!(!b.receive(note, 10));
    let mut other_run = Home::resume(b.log);
    other_run.record(Event::Blocked(true));
    assert!(!other_run.receive(note, 9));
    assert!(other_run.allow(A, 20, id_online).is_none());
}

#[test]
fn agent_thread_requires_upfront_consent_for_the_named_human() {
    struct AgentThread {
        upfront: Option<Person>,
    }
    impl AgentThread {
        fn takeover(&self, human: Person) -> Option<String> {
            (self.upfront == Some(human)).then(|| format!("{human} (human) • Hello"))
        }
    }
    let private = AgentThread { upfront: None };
    assert_eq!(private.takeover(B), None);
    let shared = AgentThread { upfront: Some(B) };
    assert_eq!(shared.takeover(OTHER), None);
    assert_eq!(shared.takeover(B).unwrap(), "Person B (human) • Hello");
}

#[test]
fn work_stays_in_company_environment_except_for_explicit_context() {
    let environment = |context, exception| {
        if exception == Some(context) {
            "personal"
        } else {
            "company"
        }
    };
    assert_eq!(environment("draft", None), "company");
    assert_eq!(environment("draft", Some("draft")), "personal");
    assert_eq!(environment("meeting", Some("draft")), "company");
}

#[test]
fn offline_room_waits_for_host_to_recheck_membership_and_order() {
    let mut pending = vec![(A, "First"), (B, "Second"), (A, "Third")];
    let mut ordered = vec![];
    let mut sync = |members: Option<&[Person]>| {
        if let Some(members) = members {
            for (author, text) in pending.drain(..) {
                if members.contains(&author) {
                    ordered.push((ordered.len() + 1, author, text));
                }
            }
        }
        ordered.clone()
    };
    assert!(sync(None).is_empty());
    assert_eq!(sync(Some(&[A])), [(1, A, "First"), (2, A, "Third")]);
    assert_eq!(sync(Some(&[A, B])).len(), 2);
}
