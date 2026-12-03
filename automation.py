"""Durable, per-destination alert delivery. No credentials are stored in the queue."""
import re
import secrets
import sqlite3
import time
import urllib.parse

import core
import hooks
import mailtpl

BACKOFF = (30, 120, 600, 1800, 3600)
MAX_ATTEMPTS = 6
LEASE_SECONDS = 600
SEVERITY = {"info": 0, "warning": 1, "critical": 2}


def enqueue(sender, now=None):
    """Snapshot configured destinations for unprocessed alerts, atomically with the legacy marker."""
    now = time.time() if now is None else now
    destinations = (["email"] if sender.configured() else []) + ["hook:" + hooks.hook_id(u) for u in sender.hooks()]
    db = core.connect()
    try:
        db.execute("BEGIN IMMEDIATE")
        since = core.get_meta(db, "alert_delivery_since")
        if since is None:
            since = now - 6 * 3600  # retain the old six-hour cutoff at migration, without replaying older history
            core.set_meta(db, "alert_delivery_since", since)
        if not destinations:
            db.commit()
            return 0
        ids = [r[0] for r in db.execute("SELECT a.id FROM alert a WHERE a.sent=0 AND a.ts>? "
                                        "AND NOT EXISTS(SELECT 1 FROM alert_delivery d WHERE d.alert_id=a.id) "
                                        "ORDER BY a.id LIMIT 100", (since,))]
        db.executemany("INSERT OR IGNORE INTO alert_delivery(alert_id,destination,state,created,updated) VALUES(?,?,'queued',?,?)",
                       [(i, d, now, now) for i in ids for d in destinations])
        db.commit()
        return len(ids)
    finally:
        db.close()


def claim(now=None):
    now = time.time() if now is None else now
    token = secrets.token_hex(16)
    db = core.connect()
    try:
        db.execute("BEGIN IMMEDIATE")
        db.execute("UPDATE alert_delivery SET state=CASE WHEN attempts>=COALESCE((SELECT max_attempts FROM "
                   "automation_destination WHERE destination=alert_delivery.destination), ?) THEN 'failed' ELSE 'queued' END, "
                   "error='Previous worker stopped before confirming delivery; retry may duplicate it.', "
                   "lease=NULL, lease_until=NULL, updated=? WHERE state='running' AND lease_until<?", (MAX_ATTEMPTS, now, now))
        db.execute("UPDATE alert_delivery SET state='failed',updated=?,error='Delivery reached the configured attempt limit.' "
                   "WHERE state='queued' AND attempts>0 AND attempts>=COALESCE((SELECT max_attempts FROM "
                   "automation_destination WHERE destination=alert_delivery.destination), ?)", (now, MAX_ATTEMPTS))
        db.execute("UPDATE alert SET sent=2 WHERE sent=0 AND id IN (SELECT alert_id FROM alert_delivery WHERE state='failed') "
                   "AND NOT EXISTS(SELECT 1 FROM alert_delivery d WHERE d.alert_id=alert.id AND d.state IN ('queued','running'))")
        first = db.execute("SELECT destination FROM alert_delivery d WHERE state='queued' AND not_before<=? "
                           "AND NOT EXISTS(SELECT 1 FROM automation_destination p WHERE p.destination=d.destination AND p.paused=1) "
                           "ORDER BY id LIMIT 1", (now,)).fetchone()
        if not first:
            db.commit()
            return None
        dest = first[0]
        limit = 20 if dest == "email" else 8  # hooks.deliver_alerts sends at most eight status messages
        ids = [r[0] for r in db.execute("SELECT id FROM alert_delivery WHERE destination=? AND state='queued' "
                                        "AND not_before<=? ORDER BY id LIMIT ?", (dest, now, limit))]
        db.executemany("UPDATE alert_delivery SET state='running', attempts=attempts+1, lease=?, lease_until=?, updated=? WHERE id=?",
                       [(token, now + LEASE_SECONDS, now, i) for i in ids])
        db.row_factory = sqlite3.Row
        rows = [dict(r) for r in db.execute("SELECT a.*, d.id AS delivery_id, d.attempts FROM alert_delivery d "
                                            "JOIN alert a ON a.id=d.alert_id WHERE d.lease=? ORDER BY d.id", (token,))]
        db.commit()
        return {"destination": dest, "lease": token, "rows": rows}
    finally:
        db.close()


def safe_error(error):
    # Do not persist provider response bodies, URLs, addresses, credentials or arbitrary exception text.
    if str(error) == "destination unavailable":
        return "Destination was removed or is not configured; restore it before retrying."
    if str(error) == "hourly e-mail limit reached":
        return "The hourly e-mail limit was reached; retry after the limit resets."
    code = getattr(error, "code", 0)
    if isinstance(code, int) and 400 <= code <= 599:
        return "Remote service returned HTTP %d; check destination configuration and availability." % code
    return "Delivery failed (%s); check destination configuration and connectivity." % type(error).__name__


def settle(batch, delivered=None, error=None, now=None):
    now = time.time() if now is None else now
    delivered = set(delivered or ())
    db = core.connect()
    try:
        with db:
            setting = db.execute('SELECT max_attempts FROM automation_destination WHERE destination=?', (batch['destination'],)).fetchone()
            max_attempts = setting[0] if setting else MAX_ATTEMPTS
            for row in batch["rows"]:
                attempts = row["attempts"]
                state = ("failed" if attempts >= max_attempts else "queued") if error else (
                    "delivered" if row["id"] in delivered else "skipped")
                due = now + BACKOFF[min(attempts - 1, len(BACKOFF) - 1)] if error and state == "queued" else 0
                changed = db.execute("UPDATE alert_delivery SET state=?,error=?,not_before=?,lease=NULL,lease_until=NULL,updated=? "
                           "WHERE id=? AND state='running' AND lease=?",
                           (state, safe_error(error) if error else "", due, now, row["delivery_id"], batch["lease"]))
                if changed.rowcount and state == "delivered":
                    db.execute("UPDATE alert SET sent=1 WHERE id=?", (row["id"],))
                elif changed.rowcount and state in ("skipped", "failed"):
                    db.execute("UPDATE alert SET sent=2 WHERE id=? AND sent=0 AND NOT EXISTS("
                               "SELECT 1 FROM alert_delivery WHERE alert_id=? AND state IN ('queued','running'))",
                               (row["id"], row["id"]))
    finally:
        db.close()


def deliver(sender, max_batches=5):
    enqueue(sender)
    for _ in range(max_batches):
        batch = claim()
        if not batch:
            return
        try:
            dest, rows = batch["destination"], batch["rows"]
            minsev = SEVERITY.get(core.CFG["alerts"].get("min_severity"), 1)
            if dest == "email":
                if not sender.configured():
                    raise RuntimeError("destination unavailable")
                cfg = core.CFG["alerts"]
                silenced = set(cfg.get("silenced_alerts") or ())
                candidates = [r for r in rows if SEVERITY.get(r["severity"], 0) >= minsev
                              and (cfg.get("mail_silenced", False) or r["key"] not in silenced)]
                limit = int(cfg.get("max_per_alert_per_hour", 1))
                counts = {}
                if candidates:
                    db = core.connect()
                    try:
                        counts = dict(db.execute("SELECT a.key,count(*) FROM alert_delivery d JOIN alert a ON a.id=d.alert_id "
                                                 "WHERE d.destination='email' AND d.state='delivered' AND d.updated>? "
                                                 "GROUP BY a.key", (time.time() - 3600,)).fetchall())
                    finally:
                        db.close()
                selected = []
                for row in candidates:
                    key = row["key"]
                    if not key or counts.get(key, 0) < limit:
                        selected.append(row)
                        if key:
                            counts[key] = counts.get(key, 0) + 1
                if selected:
                    message = mailtpl.build("alert", mailtpl.alert_vars(selected))
                    sender.send(message["subject"], message["text"], message["html"], kind="alert")
                done = {r["id"] for r in selected}
            else:
                url = hooks.url_of(dest[5:]) if dest.startswith("hook:") else None
                if not url:
                    raise RuntimeError("destination unavailable")
                done = hooks.deliver_alerts(url, rows, minsev)
            settle(batch, done)
        except Exception as e:
            settle(batch, error=e)
            core.log("alert delivery: " + safe_error(e))


def destination_label(dest):
    if dest == "email":
        return "E-mail"
    if dest.startswith("hook:"):
        hid = dest[5:]
        url = hooks.url_of(hid)
        if url:
            name = hooks.profile(hid).get("name") or urllib.parse.urlsplit(url).hostname or "Webhook"
            return "%s · %s" % (name, hid)
        return "Removed webhook · " + hid
    return "Unknown destination"


def history():
    import alerts
    db = core.connect()
    db.row_factory = sqlite3.Row
    try:
        rows = [dict(r) for r in db.execute("SELECT d.id,d.alert_id,d.destination,d.state,d.attempts,d.created,d.updated,"
                                           "d.not_before,d.error,a.title,a.severity FROM alert_delivery d "
                                           "JOIN alert a ON a.id=d.alert_id ORDER BY d.id DESC LIMIT 100")]
        counts = dict(db.execute("SELECT state,count(*) FROM alert_delivery GROUP BY state").fetchall())
        settings = {r['destination']: dict(r) for r in db.execute('SELECT destination,paused,max_attempts FROM automation_destination')}
        known = {r[0] for r in db.execute('SELECT DISTINCT destination FROM alert_delivery')}
    finally:
        db.close()
    known.update(settings)
    known.update('hook:' + hooks.hook_id(u) for u in hooks.urls())
    if alerts.mail_ready() and core.CFG['alerts'].get('to'):
        known.add('email')
    for row in rows:
        row['destination_label'] = destination_label(row['destination'])
    destinations = [{'id': dest, 'label': destination_label(dest), 'paused': bool(settings.get(dest, {}).get('paused')),
                     'max_attempts': settings.get(dest, {}).get('max_attempts', MAX_ATTEMPTS)} for dest in sorted(known)]
    return {"deliveries": rows, "counts": counts, "destinations": destinations}


def configure(destination, paused, max_attempts):
    if not isinstance(destination, str) or not (destination == 'email' or re.fullmatch(r'hook:[0-9a-f]{12}', destination)):
        raise ValueError('Choose a destination')
    if not isinstance(paused, bool) or isinstance(max_attempts, bool) or not isinstance(max_attempts, int) or not 1 <= max_attempts <= 10:
        raise ValueError('Set a retry limit between 1 and 10 attempts')
    db = core.connect()
    try:
        with db:
            known = destination == 'email' or (destination.startswith('hook:') and hooks.url_of(destination[5:]))
            if not known:
                known = db.execute('SELECT 1 FROM alert_delivery WHERE destination=? LIMIT 1', (destination,)).fetchone()
            if not known:
                raise ValueError('Destination is not configured or in delivery history')
            db.execute('INSERT INTO automation_destination(destination,paused,max_attempts,updated) VALUES(?,?,?,?) '
                       'ON CONFLICT(destination) DO UPDATE SET paused=excluded.paused,max_attempts=excluded.max_attempts,updated=excluded.updated',
                       (destination, int(paused), max_attempts, time.time()))
    finally:
        db.close()
    return history()


def retry(delivery_id):
    try:
        delivery_id = int(delivery_id)
    except (ValueError, TypeError):
        raise ValueError("choose a delivery")
    db = core.connect()
    try:
        with db:
            cur = db.execute("UPDATE alert_delivery SET state='queued',attempts=0,not_before=0,error='',updated=? "
                             "WHERE id=? AND state='failed'", (time.time(), delivery_id))
            if not cur.rowcount:
                raise ValueError("only failed deliveries can be retried")
    finally:
        db.close()
