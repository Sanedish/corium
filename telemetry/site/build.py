#!/usr/bin/env python3
"""Build src/ -> dist/.

- Scripts, styles and background masks get content-hashed file names. Cloudflare keeps
  static files by URL for months, so a changed file must never reuse a name.
- index.html gets the hashed URLs plus Subresource Integrity (sha384): if any byte of an asset is altered in
  transit, at the CDN edge or on disk, the browser refuses to run it.
- dist/manifest.json lists exactly which asset files the telemetry service may serve (it reads the list once
  at start-up; nothing else in static/ is reachable).

Usage:  python build.py        then  deploy.ps1   (or copy dist/* into ..\\static and restart "Strata Telemetry")
"""
import base64, hashlib, json, pathlib, re, shutil, sys
from urllib.parse import unquote

ROOT = pathlib.Path(__file__).resolve().parent
SRC, DIST = ROOT / "src", ROOT / "dist"
SHARED = ROOT.parent.parent / "static"
HASHED = ["styles.css", "themes.css", "dashboard.css", "boot.js", "app.js"]
FIXED = ["fonts/archivo-latin.woff2", "fonts/inter-latin.woff2"]


def main():
    if DIST.exists():
        shutil.rmtree(DIST)
    shutil.copytree(SRC, DIST)
    for name in ("styles.css", "themes.css", "boot.js"):
        shutil.copyfile(SHARED / name, DIST / name)

    # Keep the dashboard's built-in patterns under the public page's same-origin image policy.
    masks = set()

    def mask_url(match):
        data = unquote(match[1]).encode()
        name = f"pattern.{hashlib.sha256(data).hexdigest()[:10]}.svg"
        if name not in masks:
            (DIST / name).write_bytes(data)
            masks.add(name)
        return f'url("/{name}")'

    themes = DIST / "themes.css"
    css = re.sub(r'url\("data:image/svg\+xml,([^"]+)"\)', mask_url, themes.read_text(encoding="utf-8"))
    themes.write_text(css, encoding="utf-8", newline="\n")

    names, sri = {}, {}
    for name in HASHED:
        f = DIST / name
        data = f.read_bytes()
        stem, dot, ext = name.rpartition(".")
        hashed = f"{stem}.{hashlib.sha256(data).hexdigest()[:10]}.{ext}"
        f.rename(DIST / hashed)
        names[name] = hashed
        sri[name] = "sha384-" + base64.b64encode(hashlib.sha384(data).digest()).decode()
    for name in FIXED:
        if not (DIST / name).is_file():
            sys.exit(f"missing {name}")

    html_path = DIST / "index.html"
    html = html_path.read_text(encoding="utf-8")
    html = re.sub(r"\{\{path:([A-Za-z0-9._/-]+)\}\}", lambda m: "/" + names[m.group(1)], html)
    html = re.sub(r"\{\{sri:([A-Za-z0-9._/-]+)\}\}", lambda m: sri[m.group(1)], html)
    if "{{" in html.replace("{{SITE}}", "").replace("{{STATS_APPEARANCE}}", ""):
        sys.exit("unresolved placeholder left in index.html")
    html_path.write_text(html, encoding="utf-8", newline="\n")

    assets = sorted(names.values()) + FIXED + sorted(masks)
    (DIST / "manifest.json").write_text(json.dumps({"assets": assets}, indent=2) + "\n", encoding="utf-8", newline="\n")
    print("built", DIST)
    for a in ["index.html", *assets, "manifest.json"]:
        print(f"{(DIST / a).stat().st_size:8}  {a}")


if __name__ == "__main__":
    main()
