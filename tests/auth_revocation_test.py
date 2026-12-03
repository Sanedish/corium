"""Regressions for the 22 November 2026 source review (report: sessions, revocation, pending sign-ins, activity).

1. A backup restore can't bring back a session, e-mailed code or invite: new backups leave them out, a restore of an
   older one empties them.
2. A sign-out is only reported once the database has it; until then the cache refuses the session, and a cache fill
   that read its row before a revocation can't publish it after.
3. A pending 2FA sign-in started before a revocation or a password change can't finish afterwards.
4. Writing one's own dashboard activity needs account.self, not audit.read.

Runs on its own or through run_all.py; all files and the database live in a throwaway home.
"""
import io
import os
import pathlib
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import zipfile
from unittest import mock

HOME = tempfile.TemporaryDirectory(prefix="strata-revoke-")
os.environ["STRATA_HOME"] = HOME.name
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import accounts  # noqa: E402
import auth  # noqa: E402
import backup  # noqa: E402
import core  # noqa: E402
import files  # noqa: E402
import strata  # noqa: E402

core.init_db()


def add_account(user, password_hash="h1"):
    db = core.connect()
    with db:
        db.execute("INSERT OR REPLACE INTO account(user, email, password_hash, role, created, updated) "
                   "VALUES(?, ?, ?, 'employee', ?, ?)", (user, user + "@example.test", password_hash, time.time(), time.time()))
    db.close()


def rows(table, user=None):
    db = core.connect()
    try:
        if user is None:
            return db.execute("SELECT COUNT(*) FROM %s" % table).fetchone()[0]
        return db.execute("SELECT COUNT(*) FROM %s WHERE user=? COLLATE NOCASE" % table, [user]).fetchone()[0]
    finally:
        db.close()


def seed_auth_state(user):
    db = core.connect()
    with db:
        db.execute("INSERT OR REPLACE INTO session VALUES(?,?,?,?,?,?)",
                   ["h-" + user, user, time.time() + 3600, "127.0.0.1", time.time(), 3600])
        db.execute("INSERT OR REPLACE INTO account_code VALUES(?,?,?,?,?,?)",
                   [user, user + "@example.test", "digest", time.time() + 60, 0, "login"])
        db.execute("INSERT OR REPLACE INTO account_invite(token_hash, user, email, expires, created_by) "
                   "VALUES(?,?,?,?,?)", ["inv-" + user, user, user + "@example.test", time.time() + 3600, "root"])
    db.close()


class FailingDB:
    """A connection whose writes fail (reads work): the session store's DELETE can't reach the database."""

    def __init__(self, real):
        self.real = real

    def execute(self, sql, *a):
        if sql.lstrip().upper().startswith(("DELETE", "INSERT", "UPDATE")):
            raise sqlite3.OperationalError("database is locked")
        return self.real.execute(sql, *a)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def close(self):
        self.real.close()


class BackupTests(unittest.TestCase):
    def test_new_backup_leaves_out_sign_in_state(self):
        add_account("bk1")
        seed_auth_state("bk1")
        buf = io.BytesIO()
        backup.write(buf)
        with zipfile.ZipFile(buf) as z, tempfile.TemporaryDirectory() as d:
            z.extract("strata.db", d)
            snap = sqlite3.connect(os.path.join(d, "strata.db"))
            try:
                for t in backup.AUTH_STATE:
                    self.assertEqual(snap.execute("SELECT COUNT(*) FROM %s" % t).fetchone()[0], 0, t)
                self.assertEqual(snap.execute("SELECT COUNT(*) FROM account WHERE user='bk1'").fetchone()[0], 1)
            finally:
                snap.close()

    def test_restore_of_an_older_backup_brings_back_no_session(self):
        add_account("bk2")
        seed_auth_state("bk2")
        # an older backup: a raw snapshot that still carries the session, the code and the invite
        fd, snap = tempfile.mkstemp(suffix=".db", dir=HOME.name)
        os.close(fd)
        src, dst = core.connect(), sqlite3.connect(snap)
        src.backup(dst)
        dst.close()
        src.close()
        zpath = os.path.join(HOME.name, "old-backup.zip")
        with zipfile.ZipFile(zpath, "w") as z:
            z.write(snap, "strata.db")
            z.writestr("strata.json", "{}")
        os.remove(snap)
        # since the backup: signed out, code used, invite withdrawn
        db = core.connect()
        with db:
            for t in backup.AUTH_STATE:
                db.execute("DELETE FROM %s" % t)
        db.close()
        backup.restore(zpath)
        for t in backup.AUTH_STATE:
            self.assertEqual(rows(t, "bk2"), 0, t)
        self.assertIsNotNone(accounts.get("bk2"))


class RevocationTests(unittest.TestCase):
    def setUp(self):
        self.s = strata.DBSessions(1)

    def test_failed_sign_out_is_reported_and_the_session_stays_refused(self):
        add_account("rv1")
        tok = self.s.create("rv1", "127.0.0.1")
        real = core.connect
        with mock.patch.object(core, "connect", lambda: FailingDB(real())):
            with self.assertRaises(files.FileError) as cm:
                self.s.drop(tok)
        self.assertEqual(cm.exception.code, 503)
        self.assertEqual(rows("session", "rv1"), 1)  # the database still has it...
        self.assertIsNone(self.s.get(tok))           # ...but a cache miss doesn't load it back
        self.assertIsNone(self.s.check(tok))
        self.s.drop(tok)                             # a retry that reaches the database
        self.assertEqual(rows("session", "rv1"), 0)

    def test_failed_drop_user_is_reported_and_refuses_older_sessions_only(self):
        add_account("rv2")
        tok = self.s.create("rv2", "127.0.0.1")
        real = core.connect
        with mock.patch.object(core, "connect", lambda: FailingDB(real())):
            with self.assertRaises(files.FileError):
                self.s.drop_user("RV2")
        self.assertIsNone(self.s.get(tok))
        time.sleep(0.01)
        newer = self.s.create("rv2", "127.0.0.1")  # signing in again afterwards works
        with self.s.lock:
            self.s.by_hash.clear()                 # e.g. a restart of the cache: both come from SQLite
        self.assertIsNone(self.s.get(tok))
        self.assertIsNotNone(self.s.get(newer))
        self.s.drop_user("rv2")
        self.assertEqual(rows("session", "rv2"), 0)

    def test_a_fill_that_read_before_a_revocation_does_not_publish_after(self):
        add_account("rv3")
        tok = self.s.create("rv3", "127.0.0.1")
        with self.s.lock:
            self.s.by_hash.clear()  # the next get() is a cache miss that reads SQLite
        read, go = threading.Event(), threading.Event()
        real = core.connect

        class SlowRead:
            def __init__(self):
                self.db = real()

            def execute(self, sql, *a):
                cur = self.db.execute(sql, *a)
                if sql.startswith("SELECT user, exp"):
                    row = cur.fetchone()
                    read.set()
                    go.wait(5)  # the revocation is attempted now, between the read and the publish

                    class One:
                        def fetchone(self):
                            return row
                    return One()
                return cur

            def close(self):
                self.db.close()

        got = {}
        with mock.patch.object(core, "connect", SlowRead):
            t = threading.Thread(target=lambda: got.setdefault("s", self.s.get(tok)))
            t.start()
            read.wait(5)
        revoker = threading.Thread(target=lambda: self.s.drop_user("rv3"))
        revoker.start()
        time.sleep(0.2)
        self.assertTrue(revoker.is_alive(), "the revocation waits for the fill in progress")
        go.set()
        t.join(5)
        revoker.join(5)
        self.assertIsNone(self.s.get(tok))
        self.assertIsNone(self.s.check(tok))
        self.assertEqual(rows("session", "rv3"), 0)


class PendingLoginTests(unittest.TestCase):
    def pend(self, user):
        tok = strata.App.pending.create(user, "127.0.0.1", ttl=600, step="app", ff=strata.first_factor(user))
        return strata.App.pending.get(tok)

    def test_revocation_ends_a_pending_login_and_its_codes(self):
        add_account("pd1")
        seed_auth_state("pd1")
        p = self.pend("pd1")
        self.assertTrue(strata.pending_current(p))
        strata.revoke_user("pd1")
        self.assertFalse(strata.pending_current(p))
        self.assertEqual(rows("account_code", "pd1"), 0)
        self.assertEqual(rows("session", "pd1"), 0)
        self.assertTrue(strata.pending_current(self.pend("pd1")), "a sign-in started afterwards is fine")

    def test_password_change_ends_a_pending_login(self):
        add_account("pd2", "old-hash")
        p = self.pend("pd2")
        add_account("pd2", "new-hash")  # changed elsewhere (another process, a reset link)
        self.assertFalse(strata.pending_current(p))

    def test_pending_login_without_binding_is_refused(self):
        add_account("pd3")
        tok = strata.App.pending.create("pd3", "127.0.0.1", ttl=600, step="app")
        self.assertFalse(strata.pending_current(strata.App.pending.get(tok)))


class ActivityTests(unittest.TestCase):
    def test_activity_events_need_only_the_own_account(self):
        self.assertEqual(strata.route_cap("/api/audit/events", "POST", {}, {"events": []}), "account.self")
        self.assertEqual(strata.route_cap("/api/audit/other", "GET", {}, {}), "audit.read")
        self.assertEqual(strata.route_cap("/api/logs", "GET", {"source": "activity"}, {}), "audit.read")


if __name__ == "__main__":
    unittest.main(verbosity=2)
