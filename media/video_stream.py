"""Demand-driven H.264/AAC playback using bounded, independently initialized fMP4 parts."""
import contextlib
import hashlib
import json
import math
import os
import tempfile
import time

import video


STRATEGIES = ("original", "segmented", "complete", "background", "auto")
SETTINGS = {"segment_seconds": (2, 10, 4), "read_ahead_seconds": (0, 24, 8),
            "max_read_ahead_seconds": (0, 24, 16), "idle_seconds": (5, 90, 20),
            "segment_queue": (4, 128, 32), "playback_kbps": (500, 18000, 8000)}
MIME_VIDEO = 'video/mp4; codecs="avc1.64002A"'
MIME_AUDIO = 'video/mp4; codecs="avc1.64002A,mp4a.40.2"'


def options(conf):
    raw = conf.get("video") or {}
    out = {k: max(lo, min(hi, int(raw[k]))) if type(raw.get(k)) is int else default
           for k, (lo, hi, default) in SETTINGS.items()}
    out["strategy"] = raw.get("strategy") if raw.get("strategy") in STRATEGIES else "complete"
    if raw.get("enabled") is False:
        out["strategy"] = "original"
    return out


def fingerprint(conf, mount, st):
    opts = options(conf)
    parts = ["fmp4-v1", os.path.normcase(mount["path"]), st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns,
             st.st_ctime_ns, video.spec("mp4", conf), opts["segment_seconds"], opts["playback_kbps"], opts["strategy"]]
    return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()[:32]


def job_params(rendition, part):
    return {"rendition": rendition, "part": part}


def rendition_id(source_id, timeline):
    return source_id + "-" + (timeline.get("codec") or "direct")


def part_spec(rendition, index):
    return "stream:%s:%d" % (rendition, index)


def part_key(cache, mount, rel, st, rendition, index):
    return cache.key(mount, rel, st.st_size, st.st_mtime, part_spec(rendition, index))


def probe(full, conf):
    info = video.probe(full, conf)
    opts, vc = options(conf), video.video_conf(conf)
    v = info.get("video")
    if not v or not 0 < info.get("duration", 0) <= vc["max_seconds"] or info["size"] > vc["max_bytes"]:
        raise video.VideoError("probe_error", "unsupported video or source exceeds its limits")
    audio = info.get("audio") or []
    bps = info["size"] * 8 / info["duration"]
    direct = (opts["strategy"] == "auto" and info["ext"] in ("mp4", "m4v") and v["codec"] == "h264"
              and "mp4" in info["container"].split(",") and v["pix_fmt"] == "yuv420p"
              and (not audio or len(audio) == 1 and audio[0]["codec"] == "aac")
              and v["width"] <= 1920 and v["height"] <= 1080 and 0 < v["fps"] <= 60
              and bps <= opts["playback_kbps"] * 1000)
    if direct:
        return {"duration": info["duration"], "direct": True}
    avail = video.available(conf, "mp4")
    if not avail["ok"]:
        raise video.VideoError("tool_missing", avail["error"])
    # Keep an encoder family for the entire timeline. The worker may use another device of that family.
    return {"duration": info["duration"], "video": v, "audio": bool(audio), "codec": avail["codec"],
            "fps": 60 if v["fps"] > 30 else 30, "part_seconds": opts["segment_seconds"],
            "parts": math.ceil(info["duration"] / opts["segment_seconds"])}


def command(ffmpeg, full, output, index, count, timeline, conf, dev, hw_decode=False):
    vc, opts = video.video_conf(conf), options(conf)
    seconds, fps = timeline["part_seconds"], timeline["fps"]
    remaining = timeline["duration"] - index * seconds
    duration = min(remaining, count * seconds)
    threads = str(vc["threads"])
    cap = opts["playback_kbps"]
    target = max(1, cap * 3 // 4)
    vargs = (video.gpu.video_args_for(dev, vc, target_kbps=target) if dev else
             ["-c:v", "libx264", "-preset", vc["preset_h264"], "-crf", str(vc["crf_h264"]), "-profile:v", "high"])
    vf = ["fps=%d" % fps, "scale=w='min(iw,if(gte(iw,ih),1920,1080))':h='min(ih,if(gte(iw,ih),1080,1920))'"
          ":force_original_aspect_ratio=decrease:force_divisible_by=2"] + video.gpu.filters(dev)
    pf = video.gpu.pix_fmt(dev) if dev else "yuv420p"
    cap = str(cap) + "k"
    audio = (["-map", "0:a:0", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", str(vc["audio_kbps"]) + "k",
              "-af", "aresample=async=1:first_pts=0,apad"] if timeline["audio"] else [])
    return ([ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-threads", threads,
             "-filter_threads", threads] + video.gpu.input_args(dev)
            + (video.gpu.decode_args(dev) if hw_decode else [])
            + ["-ss", "%.6f" % (index * seconds), "-protocol_whitelist", "file", "-format_whitelist", video.DEMUXERS,
               "-i", "file:" + full, "-t", "%.6f" % duration, "-map", "0:v:%d" % timeline["video"]["index"]]
            + vargs + audio + (["-pix_fmt", pf] if pf else [])
            + ["-vf", ",".join(vf), "-threads:v", threads, "-level:v", "4.2", "-bf", "0", "-g", str(seconds * fps),
               "-force_key_frames", "expr:gte(t,n_forced*%d)" % seconds, "-maxrate", cap, "-bufsize", cap,
               "-map_metadata", "-1", "-map_chapters", "-1", "-f", "segment", "-segment_time", str(seconds),
               "-reset_timestamps", "1", "-segment_format", "mp4", "-segment_format_options",
               "movflags=+empty_moov+default_base_moof+frag_keyframe", "file:" + output])


def encode(worker, run, full, st, timeline, avail, dev):
    j = run.job
    params = json.loads(j["params"])
    rend, index = params["rendition"], params["part"]
    vc, opts = video.video_conf(worker.conf), options(worker.conf)
    cache, store = worker.cache, worker.store
    seconds = timeline["part_seconds"]
    # Start and seek jobs have no speculation. Stable playback can cover adjacent gaps in one FFmpeg session.
    ahead = min(opts["read_ahead_seconds"], opts["max_read_ahead_seconds"]) // seconds if j["priority"] == 12 else 0
    if ahead and store.oldest_queued_age("video") is not None:
        ahead = 0
    if ahead and index > 0:
        prev = store.variant(part_key(cache, j["mount"], j["path"], st, rend, index - 1))
        if prev and (prev.get("secs") or 0) > seconds / 2:
            ahead = 0
        elif prev and (prev.get("secs") or 0) > seconds / 4:
            ahead = min(ahead, 1)
    ffmpeg = (avail.get("hw_ffmpeg") if dev else None) or avail.get("ffmpeg")
    started = time.monotonic()
    with contextlib.ExitStack() as stack:
        batch = []
        for idx in range(index, min(index + ahead + 1, timeline["parts"])):
            key = part_key(cache, j["mount"], j["path"], st, rend, idx)
            if not stack.enter_context(cache.lock(key).held()):
                break
            row = store.variant(key)
            if row and cache.exists(row.get("file")):
                break
            batch.append((idx, key))
        if not batch:
            return {"parts": 0}
        root = worker._sandbox_root()
        os.makedirs(root, exist_ok=True)
        tmp = stack.enter_context(tempfile.TemporaryDirectory(prefix="strata-video-", dir=root))
        output = os.path.join(tmp, "%05d.mp4")
        src_format = "%s/%s" % (timeline["video"]["codec"], timeline["video"]["pix_fmt"])
        hw_decode = bool(vc["gpu_decode"] and dev and video.gpu.hwaccel(dev)
                         and video.gpu.decode_ok(dev["id"], src_format, "gpu_copy"))
        run_opts = (max(45, len(batch) * seconds * 8), 3072, vc["cpu_pct"], video.gpu.env_for(dev))
        cmd = command(ffmpeg, full, output, index, len(batch), timeline, worker.conf, dev, hw_decode)
        result = video._run(cmd, *run_opts)
        kind = video.result_kind(result)
        if hw_decode and kind == "encode_error" and not run.lost:
            for name in os.listdir(tmp):
                os.unlink(os.path.join(tmp, name))
            cmd = command(ffmpeg, full, output, index, len(batch), timeline, worker.conf, dev)
            result = video._run(cmd, *run_opts)
            kind = video.result_kind(result)
            if not kind:
                video.gpu.decode_failed(dev["id"], src_format, "gpu_copy")
                hw_decode = False
        if kind:
            raise video.VideoError(kind, (result.err or "")[-300:])
        current = os.stat(full)
        if run.lost or (st.st_size, st.st_mtime_ns, st.st_ctime_ns) != (current.st_size, current.st_mtime_ns, current.st_ctime_ns):
            return {"stale": True}
        elapsed = time.monotonic() - started
        outputs = [os.path.join(tmp, "%05d.mp4" % n) for n in range(len(batch))]
        if not all(os.path.isfile(path) and os.path.getsize(path) for path in outputs):
            raise video.VideoError("encode_error", "FFmpeg did not produce the expected parts")
        for (idx, key), path in zip(batch, outputs):
            size = os.path.getsize(path)
            rel = cache.adopt(key, "mp4", "vid", path)
            store.put_variant(key, mount=j["mount"], path=j["path"], src_size=st.st_size, src_mtime=st.st_mtime,
                              kind="vid", fmt="mp4", spec=part_spec(rend, idx), file=rel, bytes=size,
                              src_bytes=st.st_size, secs=elapsed / len(batch), beneficial=1)
        transcoded = min(timeline["duration"] - index * seconds, len(batch) * seconds)
        return {"parts": len(batch), "transcoded_s": transcoded, "speculative_s": max(0, transcoded - seconds),
                "seconds": elapsed, "throughput": transcoded / max(0.001, elapsed), "codec": timeline["codec"],
                "device": dev["id"] if dev else None, "hardware_decode": hw_decode}
