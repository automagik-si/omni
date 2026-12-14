use std::{
    env, fs,
    io::{self, Read, Write},
    process,
};

use offline_recovery::{Lab, AFTER_COMMIT, BEFORE_COMMIT, LOST_CONFIRMATION};

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.is_empty() {
        let exe = env::current_exe()?;
        for checkpoint in offline_recovery::CHECKPOINTS {
            checkpoint(&Lab::new(&exe));
        }
        return Ok(());
    }

    let [actor, fault] = args.as_slice() else {
        return Err(io::Error::other("run without arguments for the demo"));
    };
    let mut request = String::new();
    io::stdin().read_to_string(&mut request)?;
    let log = match fs::read_to_string("events") {
        Ok(log) => log,
        Err(err) if err.kind() == io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(err),
    };
    let response = handle(actor, &request, &log, fault)?;
    println!("{response}");
    Ok(())
}

// One writer per directory. Only complete, synced events precede a crash point.
fn record(event: &str) -> io::Result<()> {
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open("events")?;
    writeln!(file, "{event}")?;
    file.sync_all()
}

fn message(id: &str, body: &str) -> bool {
    !id.is_empty()
        && id.bytes().all(|b| b.is_ascii_digit())
        && !body.is_empty()
        && body.bytes().all(|b| b.is_ascii_lowercase())
}

fn handle(actor: &str, request: &str, log: &str, fault: &str) -> io::Result<String> {
    let fields: Vec<_> = request.split_ascii_whitespace().collect();
    let seen = |event: &str| log.lines().any(|line| line == event);
    let lookup = |kind: &str, id: &str| {
        let prefix = format!("{kind} {id} ");
        log.lines().find_map(|line| line.strip_prefix(&prefix))
    };
    let save = |kind: &str, id: &str, body: &str| match lookup(kind, id) {
        Some(existing) if existing != body => Err(io::Error::other("conflicting ID")),
        Some(_) => Ok(()),
        None => record(&format!("{kind} {id} {body}")),
    };
    let confirmed = |id: &str| lookup("confirmed", id).is_some();
    let removed = |id: &str| seen(&format!("removed {id}"));

    match (actor, fields.as_slice()) {
        ("sender", ["queue", id, body]) if message(id, body) && !confirmed(id) => {
            save("queued", id, body)?;
            if fault == "after-commit" {
                process::exit(AFTER_COMMIT);
            }
            Ok(format!("submit {id} {body}"))
        }
        ("sender", ["retry", id]) if !confirmed(id) => {
            let body = lookup("queued", id).ok_or_else(|| io::Error::other("unknown ID"))?;
            Ok(format!("submit {id} {body}"))
        }
        ("sender", ["held", id]) if lookup("queued", id).is_some() && !confirmed(id) => {
            if !seen(&format!("held {id}")) {
                record(&format!("held {id}"))?;
            }
            Ok("unconfirmed".into())
        }
        ("sender", ["ack", id, position])
            if seen(&format!("held {id}")) && position.parse::<usize>().is_ok_and(|n| n > 0) =>
        {
            save("confirmed", id, position)?;
            Ok(format!("remove {id}"))
        }
        ("sender", ["status", id]) if lookup("queued", id).is_some() => {
            if let Some(position) = lookup("confirmed", id) {
                Ok(format!("confirmed {id} {position}"))
            } else if seen(&format!("held {id}")) {
                Ok("unconfirmed".into())
            } else {
                Ok("queued".into())
            }
        }
        ("mailbox", ["disable"]) => {
            record("disabled")?;
            Ok("disabled".into())
        }
        ("mailbox", _) if seen("disabled") => Ok("unavailable".into()),
        ("mailbox", ["submit", id, body]) if message(id, body) && !removed(id) => {
            save("stored", id, body)?;
            if fault == "after-commit" {
                process::exit(AFTER_COMMIT);
            }
            Ok(format!("held {id}"))
        }
        ("mailbox", ["pickup", id]) if removed(id) => Ok("empty".into()),
        ("mailbox", ["pickup", id]) => {
            let body = lookup("stored", id).ok_or_else(|| io::Error::other("unknown ID"))?;
            Ok(format!("deliver {id} {body}"))
        }
        // Relay confirmations without caching a receipt for a later, possibly blocked retry.
        ("mailbox", ["ack", id, position])
            if lookup("stored", id).is_some()
                && !removed(id)
                && position.parse::<usize>().is_ok_and(|n| n > 0) =>
        {
            if fault == "lose-confirmation" {
                process::exit(LOST_CONFIRMATION);
            }
            Ok(format!("ack {id} {position}"))
        }
        ("mailbox", ["remove", id]) if lookup("stored", id).is_some() => {
            if !removed(id) {
                record(&format!("removed {id}"))?;
            }
            Ok("removed".into())
        }
        ("recipient", ["block"]) => {
            record("blocked")?;
            Ok("blocked".into())
        }
        ("recipient", ["deliver", id, body]) if message(id, body) => {
            // Check current permission even for retries of already accepted IDs.
            if seen("blocked") {
                return Ok("unavailable".into());
            }
            let inbox = log
                .lines()
                .filter_map(|line| line.strip_prefix("accepted "));
            let prefix = format!("{id} ");
            let mut position = 1;
            for entry in inbox {
                if let Some(original) = entry.strip_prefix(&prefix) {
                    if original != *body {
                        return Err(io::Error::other("conflicting ID"));
                    }
                    return Ok(format!("ack {id} {position}"));
                }
                position += 1;
            }
            if fault == "before-commit" {
                process::exit(BEFORE_COMMIT);
            }
            record(&format!("accepted {id} {body}"))?;
            if fault == "after-commit" {
                process::exit(AFTER_COMMIT);
            }
            Ok(format!("ack {id} {position}"))
        }
        _ => Err(io::Error::other("invalid actor command")),
    }
}
