"""Auto-ban widening to a range (rules.ban_all): enough banned addresses in one /24 ban the /24, once, without errors."""
import os
import json
import shutil
import sys
import tempfile
import time
from unittest import mock

home = tempfile.mkdtemp(prefix="strata-autoban-")
os.environ["STRATA_HOME"] = home
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import core  # noqa: E402
import rules  # noqa: E402


def request(path, timestamp):
    return core.parse_line(json.dumps({
        "msg": "handled request", "ts": timestamp, "status": 404,
        "request": {"method": "GET", "uri": path, "client_ip": "198.51.100.9", "host": "cdn.example",
                    "headers": {"User-Agent": ["Mozilla/5.0 Firefox/130.0"]}},
    }))


def verify_probe_scoring(t):
    config = dict(ab, probes=3, window_minutes=15)
    with mock.patch.object(rules.VERIFY, "start"):
        crack = rules.Crackdown()
        for i, path in enumerate(["/.git/HEAD", "/.git/HEAD", "/%2egit/HEAD?download=1", "/.git/HEAD/"]):
            verdict = crack.observe(request(path, t + i), config)
            assert not verdict or verdict[0] == "suspect", verdict
        assert crack.observe(request("/.env", t + 4), config)[0] == "suspect"
        assert crack.observe(request("/.ssh/config", t + 5), config)[:2] == ("ban", "credentials")

        crack = rules.Crackdown()
        for i in range(4):
            verdict = crack.observe(request("/wp-login.php", t + i), config)
            assert not verdict or verdict[0] == "suspect", verdict
        assert crack.observe(request("/phpmyadmin/index.php", t + 4), config)[0] == "suspect"
        assert crack.observe(request("/wp-admin/index.php", t + 5), config)[:2] == ("ban", "scanner")

        crack = rules.Crackdown()
        crack.observe(request("/.git/HEAD", t), config)
        crack.observe(request("/.env", t + 1), config)
        assert crack.observe(request("/.ssh/config", t + 902), config)[0] == "suspect"


core.init_db()
db = core.connect()
ab = dict(core.CFG["autoban"], subnet_after=3)
t = time.time()
verify_probe_scoring(t)
bans = [("198.51.100.%d" % i, "probing", "3 probes", "/.env", "", "") for i in (10, 11, 12, 13)]
with db:
    banned = rules.ban_all(db, bans, ab, t, [])
rows = db.execute("SELECT kind, value FROM blacklist WHERE source='autoban' ORDER BY kind, value").fetchall()
db.close()
shutil.rmtree(home, ignore_errors=True)
ok =banned.count("198.51.100.0/24") == 1 and ("cidr", "198.51.100.0/24") in rows and len(rows) == 5
print(("PASS " if ok else "FAIL ") + "four addresses in one /24 ban the range once", "" if ok else rows)
sys.exit(0 if ok else 1)
