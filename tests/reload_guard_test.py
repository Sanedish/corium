"""rules.caddy("reload") must never fall back to the default admin address (localhost:2019) via `admin off`.

    python tests/reload_guard_test.py

Regression test for the 2026-11-23 outage: a test Caddyfile with `admin off` was reloaded with the real caddy.exe,
which replaced the production Caddy's config through localhost:2019.
"""
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import run_all as ra  # noqa: E402

root = tempfile.mkdtemp(prefix="strata-guard-")
ra.make_home(root)
import rules  # noqa: E402

rules.CFG["instance"]["dry_run"] = False
calls = []


class _R:
    returncode, stdout, stderr = 0, "Valid", ""


rules.subprocess.run = lambda *a, **k: (calls.append(a[0]), _R())[1]
off = os.path.join(root, "off.caddy")
with open(off, "w") as f:
    f.write("{\n\tadmin off\n}\n")
ok = os.path.join(root, "ok.caddy")
with open(ok, "w") as f:
    f.write("{\n\tadmin 127.0.0.1:12345\n}\n")

fails = 0


def check(name, cond):
    global fails
    print(("PASS " if cond else "FAIL ") + name)
    fails += 0 if cond else 1


code, msg = rules.caddy("reload", "--config", off, "--adapter", "caddyfile")
check("admin off reload is refused and caddy is not run", code != 0 and "refusing" in msg and not calls)
code, msg = rules.caddy("reload", "--config", off, "--address", "127.0.0.1:1")
check("admin off reload with explicit --address is allowed", code == 0 and len(calls) == 1)
code, msg = rules.caddy("reload", "--config", ok, "--adapter", "caddyfile")
check("config with its own admin address is allowed", code == 0 and len(calls) == 2)
sys.exit(1 if fails else 0)
