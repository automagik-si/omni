use std::collections::BTreeMap;

#[cfg(test)]
mod tests;

type Person = &'static str;
type Tick = u32;
type Id = (Person, usize);
const A: Person = "Person A";
const B: Person = "Person B";

// Each home has one correspondent in this example.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Grant {
    sender: Person,
    recipient: Person,
    generation: usize,
    expires: Tick,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Note {
    id: Id,
    grant: Grant,
    text: &'static str,
}

// The intermediary can route and compare items without understanding their contents.
struct Mailbox<T>(BTreeMap<Id, (Person, T)>);

impl<T: Eq> Mailbox<T> {
    fn store(&mut self, id: Id, to: Person, item: T) -> bool {
        let parcel = (to, item);
        if let Some(old) = self.0.get(&id) {
            return old == &parcel;
        }
        self.0.insert(id, parcel);
        true
    }

    // None means the pickup was interrupted. Only a final decision retires the item.
    fn offer(
        &mut self,
        id: Id,
        who: Person,
        decide: impl FnOnce(&T) -> Option<bool>,
    ) -> Option<bool> {
        let (to, item) = self.0.get(&id)?;
        if *to != who {
            return None;
        }
        let accepted = decide(item)?;
        self.0.remove(&id);
        Some(accepted)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Status {
    QueuedLocally,
    MailboxAccepted,
    Unconfirmed,
    Accepted,
}

#[derive(Clone, Copy)]
enum Event {
    Granted(Grant),
    Revoked,
    Blocked(bool),
    Queued(Note),
    Progress(Id, Status),
    Received(Note),
}

struct Log {
    owner: Person,
    events: Vec<Event>,
}

struct Home {
    log: Log,
    grant: Option<Grant>,
    blocked: bool,
    outbox: BTreeMap<Id, (Note, Status)>,
    inbox: Vec<Note>,
}

impl Home {
    fn new(owner: Person) -> Self {
        Self {
            log: Log {
                owner,
                events: vec![],
            },
            grant: None,
            blocked: false,
            outbox: BTreeMap::new(),
            inbox: vec![],
        }
    }

    fn resume(log: Log) -> Self {
        let mut home = Self::new(log.owner);
        for event in log.events {
            home.record(event);
        }
        home
    }

    fn record(&mut self, event: Event) {
        self.log.events.push(event);
        match event {
            Event::Granted(g) => self.grant = Some(g),
            Event::Revoked => self.grant = None,
            Event::Blocked(blocked) => {
                self.blocked = blocked;
                self.grant = None;
            }
            Event::Queued(note) => {
                self.outbox.insert(note.id, (note, Status::QueuedLocally));
            }
            Event::Progress(id, status) => self.outbox.get_mut(&id).unwrap().1 = status,
            Event::Received(note) => self.inbox.push(note),
        }
    }

    fn allow(&mut self, sender: Person, expires: Tick, id_online: bool) -> Option<Grant> {
        if !id_online || self.blocked {
            return None;
        }
        let grant = Grant {
            sender,
            recipient: self.log.owner,
            generation: self.log.events.len() + 1,
            expires,
        };
        self.record(Event::Granted(grant));
        Some(grant)
    }

    fn queue(&mut self, grant: Grant, text: &'static str) -> Id {
        assert_eq!(self.log.owner, grant.sender);
        assert!(!self.blocked);
        let id = (self.log.owner, self.outbox.len() + 1);
        self.record(Event::Queued(Note { id, grant, text }));
        id
    }

    fn send(
        &mut self,
        id: Id,
        direct: Option<&mut Home>,
        relay: Option<&mut Mailbox<Note>>,
        now: Tick,
    ) {
        let (note, status) = self.outbox[&id];
        if self.blocked || now >= note.grant.expires || status == Status::Accepted {
            return;
        }
        if let Some(peer) = direct {
            // Record the attempt before handing over the item. The receipt travels separately.
            self.record(Event::Progress(id, Status::Unconfirmed));
            peer.receive(note, now);
        } else if let Some(relay) = relay {
            if relay.store(id, note.grant.recipient, note) && status == Status::QueuedLocally {
                self.record(Event::Progress(id, Status::MailboxAccepted));
            }
        }
    }

    // Both paths check current local permission before even acknowledging a duplicate.
    fn receive(&mut self, note: Note, now: Tick) -> bool {
        if self.grant != Some(note.grant)
            || note.id.0 != note.grant.sender
            || now >= note.grant.expires
        {
            return false;
        }
        if let Some(old) = self.inbox.iter().find(|old| old.id == note.id) {
            return old == &note;
        }
        self.record(Event::Received(note));
        true
    }

    fn pickup(&mut self, relay: &mut Mailbox<Note>, id: Id, now: Tick) -> bool {
        relay.offer(id, self.log.owner, |&note| {
            Some(note.id == id && self.receive(note, now))
        }) == Some(true)
    }

    fn history(&self, viewer: Person, now: Tick) -> impl Iterator<Item = &Note> {
        self.inbox.iter().filter(move |note| {
            viewer == self.log.owner
                || (viewer == note.grant.sender
                    && self.grant == Some(note.grant)
                    && now < note.grant.expires)
        })
    }

    fn receipt(&self, viewer: Person, note: Note, now: Tick) -> bool {
        viewer == note.grant.sender && self.history(viewer, now).any(|seen| *seen == note)
    }

    fn collect(&mut self, id: Id, peer: &Home, now: Tick) {
        let (note, status) = self.outbox[&id];
        if !self.blocked && status != Status::Accepted && peer.receipt(self.log.owner, note, now) {
            self.record(Event::Progress(id, Status::Accepted));
        }
    }

    fn show(&self) {
        println!("{} sees", self.log.owner);
        for ((_, seq), (note, status)) in &self.outbox {
            let label = match status {
                Status::QueuedLocally => "Queued here",
                Status::MailboxAccepted => "Stored for delivery",
                Status::Unconfirmed => "Unconfirmed",
                Status::Accepted => "Accepted",
            };
            println!("  You #{seq} • {label} • {}", note.text);
        }
        for note in &self.inbox {
            println!("  {} (human) #{} • {}", note.id.0, note.id.1, note.text);
        }
    }
}

fn main() {
    let (mut a, mut b) = (Home::new(A), Home::new(B));
    let mut relay = Mailbox(BTreeMap::new());
    let to_b = b.allow(A, 10, true).unwrap();
    let to_a = a.allow(B, 10, true).unwrap();

    println!("B offline • direct unavailable, then a mailbox becomes available");
    let b_log = b.log;
    let id = a.queue(to_b, "Can we meet tomorrow?");
    a.send(id, None, None, 1);
    a.show();
    a.send(id, None, Some(&mut relay), 1);
    a.show();

    println!("\nA stops • B restarts, picks up once and replies");
    let a_log = a.log;
    let mut b = Home::resume(b_log);
    assert!(b.pickup(&mut relay, id, 2));
    let reply = b.queue(to_a, "Yes, at noon.");
    b.send(reply, None, None, 2);
    b.show();

    println!("\nA returns • acknowledgement of B's direct reply is lost");
    let mut a = Home::resume(a_log);
    a.collect(id, &b, 3);
    b.send(reply, Some(&mut a), None, 3);
    a.show();
    b.show();

    println!("\nB retries directly • A still sees one reply");
    b.send(reply, Some(&mut a), None, 4);
    b.collect(reply, &a, 4);
    a.show();
    b.show();

    println!("\nB revokes permission before the next pickup");
    let next = a.queue(to_b, "Which room?");
    a.send(next, None, Some(&mut relay), 5);
    b.record(Event::Revoked);
    assert!(!b.pickup(&mut relay, next, 6));
    a.collect(next, &b, 6);
    a.show();
    b.show();

    println!("\nB grants fresh access, then blocks A before the direct receipt arrives");
    let fresh = b.allow(A, 10, true).unwrap();
    let last = a.queue(fresh, "See you tomorrow.");
    a.send(last, Some(&mut b), None, 7);
    b.record(Event::Blocked(true));
    a.collect(last, &b, 8);
    a.show();
    b.show();
}
