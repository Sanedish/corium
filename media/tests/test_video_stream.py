"""Real HTTP, worker and FFmpeg proof for demand-driven playback and persistent partial caches."""
import concurrent.futures
import gc
import http.client
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import breaker
import media
import video_stream
import worker


class TestVideoStream(unittest.TestCase):
    def setUp(self):
        ffmpeg, ffprobe = shutil.which("ffmpeg"), shutil.which("ffprobe")
        if not ffmpeg or not ffprobe:
            self.skipTest("FFmpeg and FFprobe are required")
        self.tmp = tempfile.TemporaryDirectory(prefix="corium-segment-test-")
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(gc.collect)
        self.root = Path(self.tmp.name)
        self.mount = self.root / "files"
        self.mount.mkdir()
        self.source = self.mount / "clip.mp4"
        subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=300",
                        "-f", "lavfi", "-i", "sine=sample_rate=48000:duration=300", "-c:v", "mpeg4",
                        "-c:a", "aac", str(self.source)], check=True, timeout=60)
        self.config_path = self.root / "media.json"
        self.config_path.write_text(json.dumps({"enabled": True, "cache_root": str(self.root / "media"),
            "db": str(self.root / "media.db"), "event_log": str(self.root / "events.jsonl"),
            "tools": {"ffmpeg": ffmpeg, "ffprobe": ffprobe}, "monitor": {"enabled": False},
            "video": {"strategy": "segmented", "preset_h264": "veryfast"}, "gate": {"enabled": False},
            "mounts": {"1": {"path": str(self.mount), "prefix": "/", "transforms": 1}}}), encoding="utf-8")
        self.start_media()
        self.addCleanup(self.stop_media)
        self.encoder = worker.Worker(self.svc.conf(), monitor=self.monitor, lanes=("encode",))
        self.addCleanup(self.encoder.store.close)

    def start_media(self):
        self.monitor = breaker.Monitor(sampler=lambda: (5.0, 7000.0, 30.0))
        self.monitor.tick()
        self.svc = media.Service(str(self.config_path), monitor=self.monitor)
        self.server = media.make_server("127.0.0.1:0", self.svc)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def stop_media(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)
        self.svc.store.close()

    def get(self, target, method="GET"):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=15)
        try:
            connection.request(method, target, headers={"X-Strata-Mount": "1", "X-Strata-Client-Ip": "127.0.0.1"})
            response = connection.getresponse()
            return response.status, response.getheader("Cache-Control"), response.read()
        finally:
            connection.close()

    def step(self):
        self.assertEqual(self.encoder.lane_step(self.encoder.lanes["encode"]), "ran")

    def coverage(self, rendition):
        prefix = "stream:" + rendition + ":"
        return sorted(int(row["spec"][len(prefix):]) for row in self.svc.store.variants_for(1, "/clip.mp4")
                      if row["spec"].startswith(prefix) and row["file"])

    def test_partial_timeline_seek_and_restart(self):
        timeline_url = "/clip.mp4?video=timeline"
        self.assertEqual(self.get("/clip.mp4?video=play")[0], 200)
        self.assertEqual(self.get(timeline_url, "HEAD")[0], 202)
        self.assertEqual(self.svc.store.job_counts(), {})
        self.assertEqual(self.get(timeline_url)[0], 202)
        self.step()
        status, cache, data = self.get(timeline_url)
        self.assertEqual((status, cache), (200, "no-store"))
        timeline = json.loads(data)
        rendition = timeline["rendition"]
        self.assertEqual((timeline["duration"], timeline["partSeconds"], timeline["parts"]), (300, 4, 75))
        self.assertEqual(self.coverage(rendition), [])

        def segment(index, demand):
            return "/clip.mp4?" + urllib.parse.urlencode({"video": "part", "rendition": rendition,
                                                           "part": index, "demand": demand})

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as viewers:
            self.assertEqual(list(viewers.map(lambda _: self.get(segment(0, "start"))[0], range(4))), [202] * 4)
        self.assertEqual(self.svc.store.job_counts()["video"]["queued"], 1)
        self.step()
        self.assertEqual(self.coverage(rendition), [0])
        self.assertEqual(self.get(segment(1, "next"))[0], 202)
        self.step()
        self.assertEqual(self.coverage(rendition), [0, 1, 2, 3])
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as viewers:
            self.assertEqual(list(viewers.map(lambda index: self.get(segment(index, "seek"))[0], [65, 70])), [202, 202])
        self.step()
        self.step()
        self.assertEqual(self.coverage(rendition), [0, 1, 2, 3, 65, 70])
        self.svc.store._db().execute("UPDATE variant SET secs=10 WHERE spec=?", (video_stream.part_spec(rendition, 3),))
        self.assertEqual(self.get(segment(4, "next"))[0], 202)
        self.step()
        self.assertEqual(self.coverage(rendition), [0, 1, 2, 3, 4, 65, 70])
        self.assertEqual(self.get(segment(75, "seek"))[0], 404)

        status, cache, payload = self.get(segment(65, "seek"))
        self.assertEqual((status, cache), (200, "private, no-store"))
        self.assertIn(b"moov", payload[:4096])
        self.assertIn(b"moof", payload[:4096])
        self.stop_media()
        self.start_media()
        self.assertEqual(self.get(segment(65, "seek"))[2], payload)
        self.assertEqual(self.svc.store.job_counts()["video"], {"done": 6})

        full = os.stat(self.source)
        os.utime(self.source, ns=(full.st_atime_ns, full.st_mtime_ns + 1_000_000_000))
        self.assertEqual(self.get(segment(65, "seek"))[0], 409)
        (self.mount / "broken.mp4").write_bytes(b"not an mp4")
        malformed = "/broken.mp4?video=timeline"
        self.assertEqual(self.get(malformed)[0], 202)
        self.step()
        self.assertEqual(self.get(malformed)[0], 415)


class TestVideoDemand(unittest.TestCase):
    def test_automatic_direct_play_checks_the_actual_container(self):
        conf = {"video": {"strategy": "auto"}}
        info = {"ext": "mp4", "container": "mov,mp4", "duration": 30, "size": 1000, "audio": [],
                "video": {"codec": "h264", "pix_fmt": "yuv420p", "width": 640, "height": 360, "fps": 30}}
        with mock.patch.object(video_stream.video, "probe", return_value=info), \
                mock.patch.object(video_stream.video, "available", return_value={"ok": True, "codec": "h264"}) as available:
            self.assertTrue(video_stream.probe("clip.mp4", conf)["direct"])
            available.assert_not_called()
            info["container"] = "matroska,webm"
            self.assertEqual(video_stream.probe("clip.mp4", conf)["parts"], 8)

    def test_queue_expiry_and_steering(self):
        with tempfile.TemporaryDirectory() as temp:
            db = media.store_mod.Store(os.path.join(temp, "media.db")).init()
            try:
                self.check_expiry(db)
            finally:
                db.close()

    def check_expiry(self, db):
        now = [10.0]
        db.clock = lambda: now[0]
        params = video_stream.job_params("test-h264", 4)
        job = db.enqueue("video", 1, "/clip.mp4", params=params, demand_s=5, priority=12)
        now[0] = 13
        self.assertEqual(db.enqueue("video", 1, "/clip.mp4", params=params, demand_s=5, priority=11), job)
        now[0] = 16
        self.assertEqual(db.video_demand(1, "/clip.mp4", params)["priority"], 11)
        self.assertEqual(db.video_demand(1, "/clip.mp4", params)["demand_until"], 18)
        now[0] = 19
        self.assertIsNone(db.claim("another-worker", "video"))
        self.assertEqual(db.video_demand(1, "/clip.mp4", params)["state"], "cancelled")

        same = video_stream.job_params("test-h264", 10)
        other = video_stream.job_params("test-h264", 20)
        shared = db.enqueue("video", 1, "/clip.mp4", params=same, demand_s=5, viewer="viewer1")
        self.assertEqual(db.enqueue("video", 1, "/clip.mp4", params=same, demand_s=5, viewer="viewer2"), shared)
        db.enqueue("video", 1, "/clip.mp4", params=other, demand_s=5, viewer="viewer1")
        db.release_video_viewer("viewer1", keep_params=other)
        self.assertGreater(db.video_demand(1, "/clip.mp4", same)["demand_until"], now[0])
        db.release_video_viewer("viewer2")
        self.assertEqual(db.claim("other-worker", "video")["params"], json.dumps(other, sort_keys=True, separators=(",", ":")))
        self.assertEqual(db.video_demand(1, "/clip.mp4", same)["state"], "cancelled")
