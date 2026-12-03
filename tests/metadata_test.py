"""Metadata & location scrubbing, CDN stamping, built-in viewer/editor, and privacy toggle tests.

Run standalone:
    py -3.12 -u tests/metadata_test.py
"""
import base64
import hashlib
import http.cookiejar
import http.server
import io
import json
import os
import secrets
import shutil
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

TESTS = os.path.dirname(os.path.abspath(__file__))
CODE = os.path.dirname(TESTS)
VENDOR = os.path.join(CODE, "vendor")
if VENDOR not in sys.path:
    sys.path.insert(0, VENDOR)
if CODE not in sys.path:
    sys.path.insert(0, CODE)

import file_metadata

EDGE = os.environ.get("STRATA_BROWSER") or r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
FAILS = []


def check(cond, label, detail=""):
    if cond:
        print("PASS:", label)
    else:
        print("FAIL:", label, detail)
        FAILS.append((label, detail))


def find_caddy():
    for cand in (
        os.environ.get("STRATA_CADDY"),
        shutil.which("caddy"),
        r"C:\caddy\caddy.exe",
    ):
        if cand and os.path.isfile(cand):
            try:
                p = subprocess.run([cand, "version"], capture_output=True, text=True, timeout=5)
                if p.returncode == 0 and "stub" not in (p.stdout or "").lower():
                    return cand
            except Exception:
                pass
    return None


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_http(url, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        try:
            with urllib.request.urlopen(url, timeout=2) as r:
                return r.status
        except urllib.error.HTTPError as e:
            return e.code
        except OSError:
            time.sleep(0.15)
    raise TimeoutError("timed out waiting for %s" % url)


def make_exif_with_gps(artist="Original Photographer", software="CameraApp 1.0", lat=47.3769, lon=8.5417):
    from PIL import Image
    from PIL.TiffImagePlugin import IFDRational
    ex = Image.Exif()
    ex[0x0131] = software
    ex[0x013B] = artist
    ex[0x010E] = "Private Vacation"
    ex[0x8298] = "Private Owner"
    ex[0x8769] = {0x9286: b"ASCII\x00\x00\x00Secret camera note"}

    def deg_dms(deg):
        v = abs(float(deg))
        d = int(v)
        m_f = (v - d) * 60.0
        m = int(m_f)
        s = int(round((m_f - m) * 60.0 * 1000))
        return (IFDRational(d, 1), IFDRational(m, 1), IFDRational(s, 1000))

    ex[0x8825] = {
        1: "N" if lat >= 0 else "S",
        2: deg_dms(lat),
        3: "E" if lon >= 0 else "W",
        4: deg_dms(lon),
    }
    return ex


SAMPLE_XMP = (
    b'<?xpacket begin="\xef\xbb\xbf" id="W5M0MpCehiHzreSzNTczkc9d"?>'
    b'<x:xmpmeta xmlns:x="adobe:ns:meta/">'
    b'<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" '
    b'xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" '
    b'xmlns:Iptc4xmpCore="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/" '
    b'xmlns:dc="http://purl.org/dc/elements/1.1/">'
    b'<rdf:Description rdf:about="" photoshop:City="Zurich" Iptc4xmpCore:Location="Old Town">'
    b'<dc:creator><rdf:Seq><rdf:li>Original Photographer</rdf:li></rdf:Seq></dc:creator>'
    b'</rdf:Description></rdf:RDF></x:xmpmeta>'
)


def make_test_images(root):
    from PIL import Image, ImageCms, PngImagePlugin
    icc = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    ex = make_exif_with_gps()
    ex_bytes = ex.tobytes()
    im = Image.new("RGB", (64, 48), (60, 120, 200))

    paths = {}
    jpg = os.path.join(root, "photo.jpg")
    im.save(jpg, "JPEG", quality=92, exif=ex_bytes, xmp=SAMPLE_XMP, icc_profile=icc, comment=b"Private JPEG comment")
    paths["jpg"] = jpg

    png = os.path.join(root, "photo.png")
    pi = PngImagePlugin.PngInfo()
    pi.add_text("Software", "SecretEditor")
    pi.add_text("Author", "Original Photographer")
    pi.add_text("GPSLatitude", "47.3769")
    pi.add_itxt("XML:com.adobe.xmp", SAMPLE_XMP.decode("utf-8"))
    im.save(png, "PNG", pnginfo=pi, exif=ex_bytes, icc_profile=icc)
    paths["png"] = png

    webp = os.path.join(root, "photo.webp")
    im.save(webp, "WEBP", quality=90, exif=ex_bytes, xmp=SAMPLE_XMP, icc_profile=icc)
    paths["webp"] = webp

    avif = os.path.join(root, "photo.avif")
    try:
        im.save(avif, "AVIF", quality=80, exif=ex_bytes, xmp=SAMPLE_XMP, icc_profile=icc)
        paths["avif"] = avif
    except Exception:
        paths["avif"] = None

    tiff = os.path.join(root, "photo.tiff")
    im.save(tiff, "TIFF", exif=ex_bytes, icc_profile=icc)
    paths["tiff"] = tiff

    gif = os.path.join(root, "anim.gif")
    f1 = Image.new("RGB", (40, 40), (220, 40, 40))
    f2 = Image.new("RGB", (40, 40), (40, 220, 40))
    f1.save(gif, "GIF", save_all=True, append_images=[f2], duration=[80, 80], loop=0, comment=b"Private GIF comment")
    paths["gif"] = gif
    return paths


def make_test_pdf(path):
    import pypdf
    w = pypdf.PdfWriter()
    w.add_blank_page(width=200, height=200)
    w.add_metadata({
        "/Author": "Secret Author",
        "/Title": "Secret Report",
        "/Subject": "Confidential",
        "/Creator": "Word 2024",
        "/Producer": "Secret PDF Producer",
        "/GPSCoordinates": "47.3769, 8.5417",
    })
    with open(path, "wb") as f:
        w.write(f)


def make_test_docx(path):
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
            '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
            '</Types>'
        ))
        z.writestr("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>')
        z.writestr("docProps/core.xml", (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/">'
            '<dc:title>Secret Doc</dc:title><dc:creator>Secret Author</dc:creator></cp:coreProperties>'
        ))
        z.writestr("docProps/app.xml", (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
            '<Application>Microsoft Word</Application><Company>Secret Corp</Company></Properties>'
        ))
        z.writestr("docProps/custom.xml", '<?xml version="1.0"?><Properties><property name="SecretTag"/></Properties>')


def make_test_odt(path):
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("mimetype", "application/vnd.oasis.opendocument.text", compress_type=zipfile.ZIP_STORED)
        z.writestr("content.xml", '<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"/>')
        z.writestr("meta.xml", (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0">'
            '<office:meta><dc:title>Secret ODT</dc:title><dc:creator>Secret Author</dc:creator>'
            '<meta:generator>LibreOffice</meta:generator></office:meta></office:document-meta>'
        ))


def make_test_svg(path):
    with open(path, "w", encoding="utf-8") as f:
        f.write(
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60">\n'
            '<!-- private export comment -->\n'
            '<title>Old Secret SVG</title>\n'
            '<desc>Created by Inkscape on PrivateLaptop</desc>\n'
            '<metadata><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/">'
            '<rdf:Description><dc:creator>Secret Author</dc:creator></rdf:Description></rdf:RDF></metadata>\n'
            '<rect x="5" y="5" width="50" height="50" fill="#3572a5"/>\n'
            '</svg>\n'
        )


def test_file_metadata_unit():
    # 1. Settings validation
    s_def = file_metadata.settings({})
    check(s_def["keep_metadata"] is False and s_def["keep_location"] is False and s_def["replace_enabled"] is True,
          "default metadata policy scrubs metadata & location and enables CDN replacement")
    s_custom = file_metadata.settings({
        "keep_metadata": True, "keep_location": False, "replace_enabled": True,
        "fields": {"copyright": "From {host} ({year})"},
        "custom_fields": {"X-Node": "edge-01", "CDN_Brand": "{brand}"},
    })
    check(s_custom["keep_metadata"] is True and s_custom["custom_fields"]["X-Node"] == "edge-01",
          "settings accepts custom fields & valid partial field updates")
    for bad in (
        {"unknown": 1},
        {"keep_metadata": "yes"},
        {"keep_location": 1},
        {"fields": {"bad_field": "x"}},
        {"fields": {"comment": "a" * 301}},
        {"custom_fields": {"123bad": "x"}},
        {"custom_fields": {"k%d" % i: "v" for i in range(17)}},
    ):
        ok = False
        try:
            file_metadata.settings(bad)
        except ValueError:
            ok = True
        check(ok, "settings rejects invalid input: %s" % list(bad.keys())[0])

    # 2. Policy resolution + placeholders
    ov = {file_metadata.override_key(1, "/pic.jpg"): {"keep_metadata": None, "keep_location": True}}
    pol = file_metadata.resolve_policy(s_def, 1, "pic.jpg", ov)
    check(pol["keep_metadata"] is False and pol["keep_location"] is True and pol["is_override"] is True,
          "resolve_policy mixes global keep_metadata=False with per-file keep_location=True independently")
    stamp = file_metadata.render_stamp(s_custom, host="cdn.unit.test", rel="/sub/photo.jpg", brand="UnitCDN")
    check(stamp["source"] == "https://cdn.unit.test/sub/photo.jpg"
          and stamp["CDN_Brand"] == "UnitCDN"
          and "cdn.unit.test" in stamp["copyright"],
          "render_stamp expands placeholders & custom fields", stamp)

    root = tempfile.mkdtemp(prefix="strata-meta-unit-")
    try:
        imgs = make_test_images(root)
        # Verify initial JPEG inspection detects EXIF + XMP + GPS + ICC
        info_jpg = file_metadata.inspect_file(imgs["jpg"])
        check(info_jpg["has_location"] and abs(info_jpg["location"]["lat"] - 47.3769) < 0.01
              and info_jpg["editable"] and info_jpg["scrubbable"],
              "inspect_file detects JPEG EXIF + GPS + editable fields", info_jpg.get("location"))

        # Test all image formats across policy states
        for fmt_key in ("jpg", "png", "webp", "tiff", "avif"):
            src = imgs.get(fmt_key)
            if not src:
                continue
            ext = "jpg" if fmt_key == "jpg" else fmt_key
            # (False, False)
            out00 = os.path.join(root, "out00.%s" % ext)
            check(file_metadata.scrub_file(src, out00, ext, {"keep_metadata": False, "keep_location": False}, stamp),
                  "%s scrub (False, False)" % fmt_key)
            ins00 = file_metadata.inspect_file(out00)
            vals00 = " | ".join(e["value"] for e in ins00["entries"])
            check(not ins00["has_location"] and "Original Photographer" not in vals00 and "SecretEditor" not in vals00,
                  "%s (False, False) strips GPS and original tags" % fmt_key, vals00)
            check("cdn.unit.test" in vals00 or "UnitCDN" in vals00,
                  "%s (False, False) stamps CDN info" % fmt_key, vals00)
            from PIL import Image
            with Image.open(out00) as im00:
                check(bool(im00.info.get("icc_profile")) or fmt_key == "tiff",
                      "%s preserves ICC profile across scrub" % fmt_key)

            # (False, True)
            out01 = os.path.join(root, "out01.%s" % ext)
            check(file_metadata.scrub_file(src, out01, ext, {"keep_metadata": False, "keep_location": True}, stamp),
                  "%s scrub (False, True)" % fmt_key)
            ins01 = file_metadata.inspect_file(out01)
            vals01 = " | ".join(e["value"] for e in ins01["entries"])
            check(ins01["has_location"] and "Original Photographer" not in vals01 and ("cdn.unit.test" in vals01 or "UnitCDN" in vals01),
                  "%s (False, True) keeps GPS while replacing other metadata with CDN stamp" % fmt_key, (ins01["location"], vals01))

            # (True, False)
            out10 = os.path.join(root, "out10.%s" % ext)
            check(file_metadata.scrub_file(src, out10, ext, {"keep_metadata": True, "keep_location": False}, stamp),
                  "%s scrub (True, False)" % fmt_key)
            ins10 = file_metadata.inspect_file(out10)
            vals10 = " | ".join(e["value"] for e in ins10["entries"])
            check(not ins10["has_location"] and ("Original Photographer" in vals10 or "CameraApp" in vals10 or "SecretEditor" in vals10),
                  "%s (True, False) keeps non-location metadata while stripping GPS/location" % fmt_key, vals10)

            # (True, True) -> no-op
            out11 = os.path.join(root, "out11.%s" % ext)
            check(file_metadata.scrub_file(src, out11, ext, {"keep_metadata": True, "keep_location": True}, stamp) is False,
                  "%s (True, True) leaves original untouched" % fmt_key)

        # Animated GIF preserves frames and scrubs comment
        gif_out = os.path.join(root, "out.gif")
        check(file_metadata.scrub_file(imgs["gif"], gif_out, "gif", {"keep_metadata": False, "keep_location": False}, stamp),
              "animated GIF scrubbed")
        from PIL import Image
        with Image.open(gif_out) as go:
            check(getattr(go, "n_frames", 1) == 2 and b"Private GIF" not in (go.info.get("comment") or b"")
                  and b"cdn.unit.test" in (go.info.get("comment") or b""),
                  "animated GIF keeps 2 frames and stamps comment", go.info.get("comment"))

        # PDF unit checks
        pdf_src = os.path.join(root, "sample.pdf")
        make_test_pdf(pdf_src)
        pdf00 = os.path.join(root, "pdf00.pdf")
        check(file_metadata.scrub_file(pdf_src, pdf00, "pdf", {"keep_metadata": False, "keep_location": False}, stamp),
              "PDF scrub (False, False)")
        ins_p00 = file_metadata.inspect_file(pdf00)
        pvals00 = " | ".join(e["value"] for e in ins_p00["entries"])
        check(not ins_p00["has_location"] and "Secret Author" not in pvals00 and "UnitCDN" in pvals00,
              "PDF (False, False) strips Author/GPS and writes CDN stamp", pvals00)

        pdf10 = os.path.join(root, "pdf10.pdf")
        file_metadata.scrub_file(pdf_src, pdf10, "pdf", {"keep_metadata": True, "keep_location": False}, stamp)
        ins_p10 = file_metadata.inspect_file(pdf10)
        pvals10 = " | ".join(e["value"] for e in ins_p10["entries"])
        check(not ins_p10["has_location"] and "Secret Author" in pvals10,
              "PDF (True, False) keeps Author while stripping GPS key", pvals10)

        # DOCX + ODT unit checks
        docx_src = os.path.join(root, "doc.docx")
        odt_src = os.path.join(root, "doc.odt")
        make_test_docx(docx_src)
        make_test_odt(odt_src)
        for d_name, d_src, d_ext in (("docx", docx_src, "docx"), ("odt", odt_src, "odt")):
            d_out = os.path.join(root, "out." + d_ext)
            check(file_metadata.scrub_file(d_src, d_out, d_ext, {"keep_metadata": False, "keep_location": False}, stamp),
                  d_name + " scrub (False, False)")
            ins_d = file_metadata.inspect_file(d_out)
            dvals = " | ".join(e["value"] for e in ins_d["entries"])
            check("Secret Author" not in dvals and "Secret Corp" not in dvals and ("cdn.unit.test" in dvals or "UnitCDN" in dvals),
                  d_name + " replaces author/company with CDN stamp", dvals)
        with zipfile.ZipFile(os.path.join(root, "out.docx"), "r") as z:
            check("docProps/custom.xml" not in z.namelist(), "docx custom properties removed on scrub")

        # SVG unit checks
        svg_src = os.path.join(root, "vec.svg")
        svg_out = os.path.join(root, "out.svg")
        make_test_svg(svg_src)
        check(file_metadata.scrub_file(svg_src, svg_out, "svg", {"keep_metadata": False, "keep_location": False}, stamp),
              "SVG scrub (False, False)")
        svg_txt = open(svg_out, encoding="utf-8").read()
        check("private export comment" not in svg_txt and "Secret Author" not in svg_txt
              and "cdn.unit.test" in svg_txt and "<rect " in svg_txt,
              "SVG scrubs comments/author, stamps CDN RDF metadata, and keeps drawing", svg_txt)

        # FFmpeg Video + Audio unit checks (when ffmpeg & ffprobe are present)
        ffmpeg, ffprobe = shutil.which("ffmpeg"), shutil.which("ffprobe")
        if ffmpeg and ffprobe:
            tools = {"ffmpeg": ffmpeg, "ffprobe": ffprobe}
            mp4_src = os.path.join(root, "clip.mp4")
            r_vid = subprocess.run([
                ffmpeg, "-hide_banner", "-v", "error", "-y",
                "-f", "lavfi", "-i", "color=c=blue:s=160x120:d=1.2:r=24",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                "-metadata", "title=Home Clip", "-metadata", "artist=Alice",
                "-metadata", "location=+47.3769+008.5417/",
                "-metadata", "com.apple.quicktime.location.ISO6709=+47.3769+008.5417/",
                "-movflags", "+use_metadata_tags", mp4_src
            ], capture_output=True, text=True)
            check(r_vid.returncode == 0, "FFmpeg MP4 fixture created", r_vid.stderr)

            ins_v = file_metadata.inspect_file(mp4_src, tools=tools)
            check(ins_v["has_location"] and abs(ins_v["location"]["lat"] - 47.3769) < 0.01,
                  "inspect_video parses ISO 6709 coordinates", ins_v.get("location"))

            v00 = os.path.join(root, "v00.mp4")
            check(file_metadata.scrub_file(mp4_src, v00, "mp4", {"keep_metadata": False, "keep_location": False}, stamp, tools=tools),
                  "MP4 scrub (False, False)")
            ins_v00 = file_metadata.inspect_file(v00, tools=tools)
            vvals00 = " | ".join(e["value"] for e in ins_v00["entries"])
            check(not ins_v00["has_location"] and "Home Clip" not in vvals00 and ("cdn.unit.test" in vvals00 or "UnitCDN" in vvals00),
                  "MP4 (False, False) strips title/location and writes CDN stamp", vvals00)

            v01 = os.path.join(root, "v01.mp4")
            file_metadata.scrub_file(mp4_src, v01, "mp4", {"keep_metadata": False, "keep_location": True}, stamp, tools=tools)
            ins_v01 = file_metadata.inspect_file(v01, tools=tools)
            check(ins_v01["has_location"], "MP4 (False, True) retains location", ins_v01)

            v10 = os.path.join(root, "v10.mp4")
            file_metadata.scrub_file(mp4_src, v10, "mp4", {"keep_metadata": True, "keep_location": False}, stamp, tools=tools)
            ins_v10 = file_metadata.inspect_file(v10, tools=tools)
            vvals10 = " | ".join(e["value"] for e in ins_v10["entries"])
            check(not ins_v10["has_location"] and "Home Clip" in vvals10,
                  "MP4 (True, False) keeps title while stripping location", vvals10)

            # Audio editing preserves album art
            cov = os.path.join(root, "cov.png")
            Image.new("RGB", (64, 64), (200, 50, 90)).save(cov, "PNG")
            mp3_src = os.path.join(root, "song.mp3")
            r_aud = subprocess.run([
                ffmpeg, "-hide_banner", "-v", "error", "-y",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
                "-i", cov, "-map", "0:a:0", "-map", "1:v:0", "-c:v", "copy",
                "-disposition:v:0", "attached_pic",
                "-metadata", "title=Orig Title", "-metadata", "artist=Orig Artist",
                "-c:a", "libmp3lame", "-b:a", "192k", "-id3v2_version", "3", mp3_src
            ], capture_output=True, text=True)
            check(r_aud.returncode == 0, "MP3 with cover art fixture created", r_aud.stderr)
            mp3_ed = os.path.join(root, "song_edited.mp3")
            file_metadata.edit_file_metadata(mp3_src, mp3_ed, "mp3", updates={"title": "Edited Title", "artist": "New Artist"}, tools=tools)
            ins_ae = file_metadata.inspect_file(mp3_ed, tools=tools)
            a_map = {e["key"].lower(): e["value"] for e in ins_ae["entries"]}
            check(ins_ae["has_album_art"] and a_map.get("title") == "Edited Title" and a_map.get("artist") == "New Artist",
                  "edit_file_metadata updates MP3 tags and keeps album art", (ins_ae["has_album_art"], a_map))
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_dashboard_api_and_live_http():
    caddy_exe = find_caddy()
    root = tempfile.mkdtemp(prefix="strata-meta-e2e-")
    profile = tempfile.mkdtemp(prefix="strata-edge-meta-")
    procs = []
    try:
        dash_port = free_port()
        cdn_port = free_port()
        admin_port = free_port()
        tf_port = free_port()
        feed_port = free_port()
        gate_port = free_port()
        media_port = free_port()

        home = os.path.join(root, "home")
        files_dir = os.path.join(home, "files")
        os.makedirs(os.path.join(home, "generated"), exist_ok=True)
        os.makedirs(os.path.join(files_dir, "zone"), exist_ok=True)
        os.makedirs(os.path.join(files_dir, "other"), exist_ok=True)
        gen_path = os.path.join(home, "generated", "cdn.caddy").replace("\\", "/")

        caddyfile = os.path.join(home, "Caddyfile")
        with open(caddyfile, "w", encoding="utf-8") as f:
            f.write("{\n\tadmin 127.0.0.1:%d\n\tauto_https off\n}\nimport %s\n" % (admin_port, gen_path))
        with open(os.path.join(home, "generated", "cdn.caddy"), "w", encoding="utf-8") as f:
            f.write(":%d {\n\trespond \"boot\" 503\n}\n" % cdn_port)

        if not caddy_exe:
            stub = os.path.join(root, "caddy_stub.py")
            with open(stub, "w", encoding="utf-8") as f:
                f.write("import sys\na=sys.argv[1:]\nif a[:1]==['hash-password']: sys.stdin.read(); print('$2a$11$'+'x'*53)\nelif a[:1]==['version']: print('v2.10.2 h1:stub')\nelse: print('Valid configuration')\n")
            caddy_cmd = os.path.join(root, "caddy.cmd" if os.name == "nt" else "caddy")
            with open(caddy_cmd, "w", encoding="utf-8") as f:
                f.write('@"%s" "%s" %%*\r\n' % (sys.executable, stub) if os.name == "nt" else "#!%s\n%s\n" % (sys.executable, open(stub).read()))
            if os.name != "nt":
                os.chmod(caddy_cmd, 0o755)
            dry_run = True
        else:
            caddy_cmd = caddy_exe
            dry_run = False

        import auth
        password = "meta test pass 42"
        cfg = {
            "instance": {"id": "metatest", "name": "cdn.meta.test", "brand": "MetaCDN", "prefix": "meta_strata",
                         "dry_run": dry_run, "cdn_listen": ":%d" % cdn_port},
            "listen": "127.0.0.1:%d" % dash_port,
            "feed_listen": "127.0.0.1:%d" % feed_port,
            "transform_listen": "127.0.0.1:%d" % tf_port,
            "gate_listen": "127.0.0.1:%d" % gate_port,
            "media": {"listen": "127.0.0.1:%d" % media_port},
            "caddy_exe": caddy_cmd,
            "caddyfile": caddyfile,
            "caddy_metrics": "http://127.0.0.1:1/metrics",
            "cloudflared_metrics": "http://127.0.0.1:1/metrics",
            "cloudflared_config": os.path.join(home, "cloudflared.yml"),
            "access_log": os.path.join(home, "data", "access.log"),
            "storage_paths": [files_dir],
            "public": {"hosts": ["127.0.0.1", "localhost"]},
            "auth": {"user": "dev", "password_hash": auth.hash_password(password)},
            "alerts": {"to": ["dev@example.test"]},
        }
        with open(os.path.join(home, "strata.json"), "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2)

        # Populate test files in drive root
        imgs = make_test_images(root)
        shutil.copyfile(imgs["jpg"], os.path.join(files_dir, "gps_photo.jpg"))
        shutil.copyfile(imgs["jpg"], os.path.join(files_dir, "ui_gps.jpg"))
        shutil.copyfile(imgs["jpg"], os.path.join(files_dir, "zone", "sub.jpg"))
        shutil.copyfile(imgs["jpg"], os.path.join(files_dir, "other", "secret.jpg"))
        make_test_pdf(os.path.join(files_dir, "sample.pdf"))
        make_test_docx(os.path.join(files_dir, "doc.docx"))
        make_test_svg(os.path.join(files_dir, "vector.svg"))

        ffmpeg, ffprobe = shutil.which("ffmpeg"), shutil.which("ffprobe")
        if ffmpeg and ffprobe:
            cov = os.path.join(root, "cov.jpg")
            from PIL import Image
            Image.new("RGB", (64, 64), (10, 140, 210)).save(cov, "JPEG")
            subprocess.run([
                ffmpeg, "-hide_banner", "-v", "error", "-y",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
                "-i", cov, "-map", "0:a:0", "-map", "1:v:0", "-c:v", "copy", "-disposition:v:0", "attached_pic",
                "-metadata", "title=Track One", "-metadata", "artist=Audio Artist",
                "-c:a", "libmp3lame", "-b:a", "192k", "-id3v2_version", "3",
                os.path.join(files_dir, "album.mp3")
            ], check=True)
            subprocess.run([
                ffmpeg, "-hide_banner", "-v", "error", "-y",
                "-f", "lavfi", "-i", "color=c=green:s=128x96:d=1.0:r=24",
                "-f", "lavfi", "-i", "sine=frequency=330:duration=1.0",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                "-metadata", "title=Priv Clip", "-metadata", "location=+47.3769+008.5417/",
                "-movflags", "+use_metadata_tags", os.path.join(files_dir, "clip.mp4")
            ], check=True)

        env = dict(os.environ, STRATA_HOME=home, PYTHONIOENCODING="utf-8")
        c_env = dict(env, APPDATA=root, XDG_CONFIG_HOME=root, HOME=root)
        if caddy_exe:
            c_p = subprocess.Popen([caddy_exe, "run", "--config", caddyfile, "--adapter", "caddyfile"],
                                   cwd=CODE, env=c_env, stdout=subprocess.DEVNULL, stderr=open(os.path.join(root, "caddy.log"), "w"))
            procs.append(c_p)
            wait_http("http://127.0.0.1:%d/config/" % admin_port)

        seed_py = """
import accounts, core, json, rules, time
core.init_db()
db = core.connect()
rules.seed(db)
now = time.time()
with db:
    db.execute(
        "INSERT OR REPLACE INTO account(user,email,password_hash,role,permissions,enabled,email_verified,privacy_version,privacy_ts,created,updated) VALUES(?,?,?,?,?,1,1,?,?,?,?)",
        ["dev", "dev@example.test", core.CFG["auth"]["password_hash"], "root", '["*"]', accounts.PRIVACY_VERSION, now, now, now],
    )
    db.execute("UPDATE mount SET hosts=? WHERE id=1", ['["127.0.0.1", "localhost"]'])
    for u, role, caps, zone in (
        ("viewer", "employee", ["files.read"], "/"),
        ("editor", "employee", ["files.read", "files.edit"], "/zone"),
    ):
        acc = "write" if "files.edit" in caps else "read"
        db.execute(
            "INSERT OR REPLACE INTO account(user,email,password_hash,role,permissions,enabled,email_verified,privacy_version,privacy_ts,created,updated) VALUES(?,?,?,?,?,1,1,?,?,?,?)",
            [u, "", "", role, json.dumps(caps), accounts.PRIVACY_VERSION, now, now, now],
        )
        db.execute(
            "INSERT INTO account_zone(user,mount,path,access,caps,created,created_by) VALUES(?,?,?,?,?,?,'dev')",
            [u, 1, zone, acc, json.dumps(caps), now],
        )
rules.apply(db, "dev", "seed")
db.close()
"""
        subprocess.run([sys.executable, "-c", seed_py], cwd=CODE, env=env, check=True)

        db_path = os.path.join(home, "data", "strata.db")

        def tok_for(user):
            tok = secrets.token_urlsafe(32)
            c = sqlite3.connect(db_path)
            c.execute("INSERT OR REPLACE INTO session VALUES(?,?,?,?,?,?)",
                      [hashlib.sha256(tok.encode()).hexdigest(), user, time.time() + 3600, "127.0.0.1", time.time(), 3600])
            c.commit()
            c.close()
            return tok

        root_tok = tok_for("dev")
        view_tok = tok_for("viewer")
        edit_tok = tok_for("editor")

        if caddy_exe:
            tf_p = subprocess.Popen([sys.executable, os.path.join(CODE, "transform", "transform.py"), "--home", home],
                                    cwd=CODE, env=env, stdout=subprocess.DEVNULL, stderr=open(os.path.join(root, "tf.log"), "w"))
            procs.append(tf_p)
            wait_http("http://127.0.0.1:%d/" % tf_port)
            wait_http("http://127.0.0.1:%d/sample.pdf" % cdn_port)

        srv_p = subprocess.Popen([sys.executable, os.path.join(CODE, "strata.py"), "--home", home],
                                 cwd=CODE, env=env, stdout=subprocess.DEVNULL, stderr=open(os.path.join(root, "srv.log"), "w"))
        procs.append(srv_p)
        base = "http://127.0.0.1:%d" % dash_port
        wait_http(base + "/login")

        def api(method, path, tok, body=None):
            hdrs = {"Cookie": "meta_strata_session=" + tok}
            data = None
            if method == "POST":
                hdrs.update({"X-Strata": "1", "Origin": base, "Content-Type": "application/json"})
                data = json.dumps(body or {}).encode("utf-8")
            req = urllib.request.Request(base + path, data=data, headers=hdrs, method=method)
            try:
                with urllib.request.urlopen(req, timeout=20) as r:
                    return r.status, json.loads(r.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                raw = e.read().decode("utf-8", "replace")
                try:
                    return e.code, json.loads(raw)
                except ValueError:
                    return e.code, {"raw": raw}

        # Permissions + validation
        check(api("GET", "/api/settings/metadata", view_tok)[0] == 403, "settings/metadata requires media.manage")
        check(api("POST", "/api/settings/metadata", edit_tok, {"keep_metadata": True})[0] == 403,
              "POST settings/metadata requires media.manage")
        st, ms = api("GET", "/api/settings/metadata", root_tok)
        check(st == 200 and ms["settings"]["keep_metadata"] is False and ms["settings"]["keep_location"] is False
              and ms["brand"] == "MetaCDN", "GET /api/settings/metadata returns defaults & brand", (st, ms))
        check(api("POST", "/api/settings/metadata", root_tok, {"keep_metadata": "bad"})[0] == 400,
              "POST /api/settings/metadata validates boolean flags")

        # File metadata API & zone checks
        check(api("GET", "/api/files/metadata?mount=1&path=/gps_photo.jpg", view_tok)[0] == 200,
              "files.read can inspect file metadata")
        check(api("POST", "/api/files/metadata/policy", view_tok, {"mount": 1, "path": "/gps_photo.jpg", "keep_location": True})[0] == 403,
              "files.edit required for policy change")
        check(api("POST", "/api/files/metadata/edit", edit_tok, {"mount": 1, "path": "/other/secret.jpg", "strip_location": True})[0] == 403,
              "scoped editor cannot edit metadata outside storage zone")
        check(api("POST", "/api/files/metadata/edit", edit_tok, {"mount": 1, "path": "/zone/sub.jpg", "strip_location": True})[0] == 200,
              "scoped editor can edit metadata inside storage zone")

        # Live Caddy + Transform HTTP checks
        if caddy_exe:
            cdn_base = "http://127.0.0.1:%d" % cdn_port

            def get_cdn(u):
                req = urllib.request.Request(cdn_base + u, headers={"Host": "127.0.0.1:%d" % cdn_port})
                with urllib.request.urlopen(req, timeout=20) as r:
                    return r.status, r.read()

            def inspect_bytes(raw, ext):
                p = os.path.join(root, "dl." + ext)
                with open(p, "wb") as f:
                    f.write(raw)
                return file_metadata.inspect_file(p, tools={"ffmpeg": ffmpeg, "ffprobe": ffprobe} if ffmpeg and ffprobe else {})

            # Default policy: bare jpg, ?nocompress=1, ?w=32&fm=webp, pdf, docx, svg, mp4
            for url_path, ext, banned in (
                ("/gps_photo.jpg", "jpg", "Original Photographer"),
                ("/gps_photo.jpg?nocompress=1", "jpg", "Original Photographer"),
                ("/gps_photo.jpg?w=32&fm=webp", "webp", "Original Photographer"),
                ("/sample.pdf", "pdf", "Secret Author"),
                ("/doc.docx?nocompress=1", "docx", "Secret Author"),
                ("/vector.svg", "svg", "Secret Author"),
            ):
                sc, body = get_cdn(url_path)
                ins = inspect_bytes(body, ext)
                vals = " | ".join(e["value"] for e in ins["entries"])
                check(sc == 200 and not ins["has_location"] and banned not in vals and "MetaCDN" in vals,
                      "CDN HTTP serves scrubbed + stamped %s" % url_path, (sc, ins["has_location"], vals))
            if ffmpeg and ffprobe:
                sc, body = get_cdn("/clip.mp4")
                ins_m = inspect_bytes(body, "mp4")
                mvals = " | ".join(e["value"] for e in ins_m["entries"])
                check(sc == 200 and not ins_m["has_location"] and "Priv Clip" not in mvals and "MetaCDN" in mvals,
                      "CDN HTTP scrubs & stamps MP4", (sc, ins_m["has_location"], mvals))

            # Independent per-file Keep Location = True while Keep Metadata = False
            st, _ = api("POST", "/api/files/metadata/policy", root_tok, {"mount": 1, "path": "/gps_photo.jpg", "keep_location": True, "keep_metadata": False})
            check(st == 200, "saved per-file keep_location=True override")
            _, body = get_cdn("/gps_photo.jpg")
            ins_loc = inspect_bytes(body, "jpg")
            lvals = " | ".join(e["value"] for e in ins_loc["entries"])
            check(ins_loc["has_location"] and "Original Photographer" not in lvals and "MetaCDN" in lvals,
                  "CDN serves GPS when per-file Keep Location=True & Keep Metadata=False", (ins_loc["location"], lvals))

            # Independent per-file Keep Metadata = True while Keep Location = False
            api("POST", "/api/files/metadata/policy", root_tok, {"mount": 1, "path": "/gps_photo.jpg", "keep_metadata": True, "keep_location": False})
            _, body = get_cdn("/gps_photo.jpg")
            ins_km = inspect_bytes(body, "jpg")
            kvals = " | ".join(e["value"] for e in ins_km["entries"])
            check(not ins_km["has_location"] and "Original Photographer" in kvals,
                  "CDN keeps Artist while stripping GPS when Keep Metadata=True & Keep Location=False", kvals)

            # Reset per-file override & flip global toggles on then back off
            st, ms_ov = api("GET", "/api/settings/metadata", root_tok)
            check(st == 200 and any(o["path"] == "/gps_photo.jpg" for o in ms_ov["overrides"]),
                  "settings/metadata lists active per-file override")
            api("POST", "/api/settings/metadata/override-delete", root_tok, {"mount": 1, "path": "/gps_photo.jpg"})
            api("POST", "/api/settings/metadata", root_tok, {"keep_metadata": True, "keep_location": True})
            _, raw_orig = get_cdn("/gps_photo.jpg")
            ins_raw = inspect_bytes(raw_orig, "jpg")
            check(ins_raw["has_location"] and any("Original Photographer" in e["value"] for e in ins_raw["entries"]),
                  "global Keep Metadata=True & Keep Location=True serves original metadata + GPS")
            api("POST", "/api/settings/metadata", root_tok, {"keep_metadata": False, "keep_location": False})

        # In-place editor + version snapshot
        st, ed = api("POST", "/api/files/metadata/edit", root_tok, {
            "mount": 1, "path": "/gps_photo.jpg",
            "fields": {"artist": "Updated Editor", "description": "Edited Desc"},
        })
        check(st == 200 and any(e["value"] == "Updated Editor" for e in ed["metadata"]["entries"]),
              "POST /api/files/metadata/edit updates JPEG metadata", ed)
        _, vers = api("GET", "/api/files/versions?mount=1&path=/gps_photo.jpg", root_tok)
        check(any(v.get("note") == "metadata" for v in (vers.get("versions") or [])),
              "metadata edit preserves previous copy in Versions", vers)
        if ffmpeg and ffprobe:
            st, med = api("POST", "/api/files/metadata/edit", root_tok, {
                "mount": 1, "path": "/album.mp3",
                "fields": {"title": "New Track", "artist": "New Band"},
            })
            check(st == 200 and med["metadata"]["has_album_art"]
                  and any(e["value"] == "New Track" for e in med["metadata"]["entries"]),
                  "POST /api/files/metadata/edit updates MP3 tags and keeps album art", med)

        # Headless Edge E2E UI check
        if os.path.isfile(EDGE):
            node_js = os.path.join(root, "meta_ui_check.mjs")
            with open(node_js, "w", encoding="utf-8") as f:
                f.write("""
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const [base, tok, exe, profile] = process.argv.slice(2);
const browser = spawn(exe, ['--headless=new', '--disable-gpu', '--remote-debugging-port=0',
  '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--user-data-dir=' + profile, '--window-size=1400,900', 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
const wsUrl = await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('edge start timeout')), 15000);
  let buf = '';
  browser.stderr.on('data', d => {
    buf += d.toString();
    const m = buf.match(/DevTools listening on (ws:\\/\\/[^\\r\\n]+)/);
    if (m) { clearTimeout(t); resolve(m[1]); }
  });
  browser.on('exit', c => { clearTimeout(t); reject(new Error('edge exited ' + c)); });
});
let ws;
try {
  const pages = await (await fetch(wsUrl.replace('ws://', 'http://').replace(/\\/devtools\\/.*/, '/json'))).json();
  const pageTarget = pages.find(t => t.type === 'page') || pages[0];
  ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r, { once: true }));
  let seq = 0;
  const pending = new Map(), errors = [];
  const call = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id); pending.delete(m.id);
      m.error ? rej(new Error(m.error.message)) : res(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params.exceptionDetails?.text || 'exception');
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errors.push((m.params.args || []).map(a => a.value || a.description || '').join(' '));
    }
  });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const ev = async expr => {
    const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Network.enable');
  await call('Network.setCookie', { name: 'meta_strata_session', value: tok, url: base });
  await call('Page.navigate', { url: base });
  let booted = false;
  for (let i = 0; i < 80; i++) {
    if (await ev('typeof D !== "undefined" && typeof ACT !== "undefined" && !!D.me')) { booted = true; break; }
    await sleep(100);
  }
  assert(booted, 'dashboard booted; href=' + await ev('location.href') + ' errors=' + JSON.stringify(errors));
  await ev('ACT.setTab("metadata")');
  for (let i = 0; i < 80; i++) {
    if (await ev('Boolean(document.getElementById("md_keep_meta"))')) break;
    await sleep(100);
  }
  assert(await ev('Boolean(document.getElementById("md_keep_meta"))'), 'Metadata tab rendered');
  assert(await ev('document.getElementById("md_preview")?.textContent?.includes("MetaCDN")'), 'CDN preview displays brand');
  await ev('document.querySelector(`[data-act="metadataCustomAdd"]`).click()');
  await ev(`(() => {
    const r = document.querySelector('#md_custom_list .md-custom-row:last-child');
    r.querySelector('.md-custom-key').value = 'X-UI-Test';
    r.querySelector('.md-custom-val').value = 'Node-{brand}';
    r.querySelector('.md-custom-val').dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert(await ev('document.getElementById("md_preview")?.textContent?.includes("Node-MetaCDN")'), 'live preview updates for custom field');
  await ev('document.getElementById("metadataSave").click()');
  for (let i = 0; i < 50; i++) {
    if (await ev('D.metadata?.settings?.custom_fields?.["X-UI-Test"] === "Node-{brand}"')) break;
    await sleep(100);
  }
  assert.equal(await ev('D.metadata?.settings?.custom_fields?.["X-UI-Test"]'), 'Node-{brand}');

  // Navigate to Files and inspect ui_gps.jpg under Metadata tab
  await ev('document.querySelector(`[data-act="go"][data-arg="files"]`).click()');
  for (let i = 0; i < 80; i++) {
    if (await ev('Boolean(document.querySelector(`[data-act="fsel"][data-arg="ui_gps.jpg"]`))')) break;
    await sleep(100);
  }
  await ev('document.querySelector(`[data-act="fsel"][data-arg="ui_gps.jpg"]`).click()');
  for (let i = 0; i < 50; i++) {
    if (await ev('Boolean(document.querySelector(`[data-act="finstab"][data-arg="metadata"]`))')) break;
    await sleep(100);
  }
  await ev('document.querySelector(`[data-act="finstab"][data-arg="metadata"]`).click()');
  for (let i = 0; i < 60; i++) {
    if (await ev('Boolean(document.getElementById("fmd_keep_loc")) && document.querySelector(".fmd-alert")?.textContent?.includes("47.37690")')) break;
    await sleep(100);
  }
  assert(await ev('document.querySelector(".fmd-alert")?.textContent?.includes("47.37690")'), 'Inspector shows GPS location');
  await ev('(() => { const cb = document.getElementById("fmd_keep_loc"); cb.checked = true; cb.dispatchEvent(new Event("change", { bubbles: true })); })()');
  for (let i = 0; i < 50; i++) {
    if (await ev('D.fileMeta?.policy?.keep_location === true && D.fileMeta?.policy?.is_override === true')) break;
    await sleep(100);
  }
  assert.equal(await ev('D.fileMeta?.policy?.keep_location'), true);
  await ev(`(() => { const inp = document.querySelector('.fmd-edit-input[data-field="artist"]'); inp.value = 'Edge UI Artist'; inp.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await ev('document.querySelector(`[data-act="fmetaSave"]`).click()');
  for (let i = 0; i < 60; i++) {
    if (await ev('(D.fileMeta?.entries || []).some(e => e.value === "Edge UI Artist")')) break;
    await sleep(100);
  }
  assert(await ev('(D.fileMeta?.entries || []).some(e => e.value === "Edge UI Artist")'), 'Editor saves embedded metadata via UI');
  assert.equal(errors.length, 0, 'JS runtime errors: ' + JSON.stringify(errors));
  console.log('UI_BROWSER_OK');
} finally {
  if (ws) ws.close();
  browser.kill();
  await new Promise(r => browser.exitCode !== null ? r() : browser.once('exit', r));
}
""")
            ui = subprocess.run(["node", node_js, base, root_tok, EDGE, profile],
                                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
            check(ui.returncode == 0 and "UI_BROWSER_OK" in ui.stdout,
                  "headless Edge Settings > Metadata & Files > Inspector > Metadata E2E checks", (ui.stdout + ui.stderr)[-800:])
    finally:
        for p in procs:
            p.terminate()
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()
        shutil.rmtree(root, ignore_errors=True)
        shutil.rmtree(profile, ignore_errors=True)


if __name__ == "__main__":
    test_file_metadata_unit()
    test_dashboard_api_and_live_http()
    print("DONE:", len(FAILS), "failures")
    sys.exit(1 if FAILS else 0)
