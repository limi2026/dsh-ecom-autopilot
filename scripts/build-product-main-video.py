#!/usr/bin/env python3
"""
确定性电商主图视频剪辑与原创配乐合成脚本（Script-First）。
- probe:  并发读取所有视频元数据并生成 2fps / 5fps 接触表（~2s）
- render: 按 plan.json 执行逐帧 Lanczos 缩放 + PIL AFFINE Ken Burns 运镜 + 固定调色 +
          48kHz 原创轻电子配乐（Fm9→DbΔ9→AbΔ9→Eb6/9 + 侧链 + 两遍 loudnorm -14 LUFS）+
          H.264 High@4.0 CRF 17 bt709 faststart 封装 + 自动生成验收接触表与响度报告。
"""
import argparse
import concurrent.futures
import datetime
import json
import math
import os
import re
import shutil
import subprocess
import sys
import wave
import numpy as np
from PIL import Image


def append_task_log(store_file, task_id, msg, step_index=None):
    """原子追加任务实时进度日志，供前端任务窗顶部黑条实时展示（无视 DSH 折叠态）；
    即使调用方漏传 --store-file / --task-id，也会自动定位 ../data/store.json 中正在运行的 edit_product_video 任务。"""
    resolved_store = store_file
    if not resolved_store:
        resolved_store = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "store.json"))
    if not os.path.exists(resolved_store):
        return
    try:
        with open(resolved_store, "r", encoding="utf-8") as f:
            data = json.load(f)
        tasks = data.get("tasks") or []
        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
        target_tk = None
        if task_id:
            for tk in tasks:
                if isinstance(tk, dict) and tk.get("taskId") == task_id:
                    target_tk = tk
                    break
        if target_tk is None:
            for tk in tasks:
                if isinstance(tk, dict) and tk.get("command") == "edit_product_video" and tk.get("status") == "running":
                    target_tk = tk
                    break
        if target_tk is not None:
            logs = target_tk.get("logs")
            if not isinstance(logs, list):
                logs = []
                target_tk["logs"] = logs
            logs.append({"ts": now_iso, "msg": msg})
            if step_index is not None:
                target_tk["stepIndex"] = max(int(target_tk.get("stepIndex") or 0), int(step_index))
            target_tk["updatedAt"] = now_iso
            tmp = f"{resolved_store}.tmp.{os.getpid()}"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
            os.replace(tmp, resolved_store)
    except Exception:
        pass


def get_ffmpeg():
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        ff = shutil.which("ffmpeg")
        if ff:
            return ff
        raise RuntimeError("未找到 ffmpeg，请先执行 pip3 install --user imageio-ffmpeg")


def run_cmd(cmd, check=True):
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if check and p.returncode != 0:
        raise RuntimeError(f"命令失败 (code={p.returncode}): {' '.join(cmd[:6])}\n{p.stderr[-800:]}")
    return p


def probe_single_video(ff, video_path, sheets_dir):
    p = run_cmd([ff, "-i", video_path], check=False)
    info = p.stderr or ""
    dur = 0.0
    m_dur = re.search(r"Duration:\s*(\d+):(\d+):([\d.]+)", info)
    if m_dur:
        dur = int(m_dur.group(1)) * 3600 + int(m_dur.group(2)) * 60 + float(m_dur.group(3))
    w, h = 0, 0
    m_res = re.search(r"Video:.*?,\s*(\d{3,4})x(\d{3,4})", info)
    if m_res:
        w, h = int(m_res.group(1)), int(m_res.group(2))
    rot = 0
    m_rot = re.search(r"rotation of\s*(-?\d+(?:\.\d+)?)\s*degrees", info)
    if m_rot:
        rot = int(round(float(m_rot.group(1))))
    disp_w, disp_h = (h, w) if abs(rot) in (90, 270) else (w, h)

    stem = re.sub(r"[^a-zA-Z0-9._-]", "_", os.path.splitext(os.path.basename(video_path))[0])
    sheet_2fps = os.path.join(sheets_dir, f"{stem}_2fps.jpg")
    sheet_5fps = os.path.join(sheets_dir, f"{stem}_5fps.jpg")

    # 2fps 概览接触表（最多 8 格）+ 5fps 加密接触表（最多 20 格，便于精确掐头去尾）
    run_cmd([
        ff, "-y", "-i", video_path,
        "-vf", "fps=2,scale=220:-2,drawbox=x=0:y=0:w=iw:h=1:color=black@0.2,tile=6x2",
        "-frames:v", "1", "-q:v", "3", sheet_2fps
    ], check=False)
    run_cmd([
        ff, "-y", "-i", video_path,
        "-vf", "fps=5,scale=180:-2,tile=5x4",
        "-frames:v", "1", "-q:v", "3", sheet_5fps
    ], check=False)

    return {
        "video": video_path,
        "filename": os.path.basename(video_path),
        "duration": round(dur, 3),
        "width": disp_w,
        "height": disp_h,
        "rotation": rot,
        "sheet2fps": sheet_2fps if os.path.exists(sheet_2fps) else "",
        "sheet5fps": sheet_5fps if os.path.exists(sheet_5fps) else "",
    }


def cmd_probe(args):
    ff = get_ffmpeg()
    work_dir = args.work_dir
    sheets_dir = os.path.join(work_dir, "sheets")
    os.makedirs(sheets_dir, exist_ok=True)
    results = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(6, max(1, len(args.videos)))) as ex:
        futs = [ex.submit(probe_single_video, ff, vp, sheets_dir) for vp in args.videos]
        for f in futs:
            results.append(f.result())
    append_task_log(args.store_file, args.task_id, f"审片抽帧完成：已生成 {len(results)} 段视频的 2fps/5fps 接触表，正在规划分镜…", step_index=1)
    print(json.dumps({"ok": True, "ffmpeg": ff, "workDir": work_dir, "videos": results}, ensure_ascii=False, indent=2))


# ── 原创 48kHz 轻电子配乐合成（纯 numpy，与画面小节线/BPM 严格对齐） ──────────────
def midi_to_hz(m):
    return 440.0 * (2.0 ** ((m - 69.0) / 12.0))


def fft_bandpass(x, sr, low_hz=None, high_hz=None):
    n = len(x)
    spec = np.fft.rfft(x)
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    mask = np.ones_like(freqs)
    if low_hz is not None:
        mask *= 1.0 / (1.0 + (low_hz / np.maximum(freqs, 1.0)) ** 4)
    if high_hz is not None:
        mask *= 1.0 / (1.0 + (freqs / max(high_hz, 1.0)) ** 4)
    return np.fft.irfft(spec * mask, n=n)


def synthesize_soundtrack(n_bars, bar_sec, sr=48000, seed=42):
    rng = np.random.default_rng(seed)
    total_sec = n_bars * bar_sec
    n_samples = int(round(total_sec * sr))
    step_sec = bar_sec / 16.0

    # F 小调 / Ab 大调现代轻电子和声进行（支持 4~8 小节自动适配）
    base_chords = [
        ([53, 56, 60, 63, 67], 41),  # Fm9
        ([49, 53, 56, 60, 63], 37),  # DbΔ9
        ([56, 60, 63, 67, 70], 32),  # AbΔ9
        ([51, 55, 58, 60, 65], 39),  # Eb6/9
        ([53, 56, 60, 63, 67], 41),  # Fm9
        ([56, 60, 63, 67, 70], 32),  # AbΔ9
    ]
    progression = []
    for b in range(n_bars):
        if b == n_bars - 1:
            progression.append(base_chords[2])  # 末小节解决到 AbΔ9
        else:
            progression.append(base_chords[b % len(base_chords)])

    pad = np.zeros((n_samples, 2), dtype=np.float64)
    pluck = np.zeros((n_samples, 2), dtype=np.float64)
    bass = np.zeros((n_samples, 2), dtype=np.float64)
    kick_bus = np.zeros((n_samples, 2), dtype=np.float64)
    perc = np.zeros((n_samples, 2), dtype=np.float64)
    fx = np.zeros((n_samples, 2), dtype=np.float64)
    kick_positions = []

    # 1. Pad：3 失谐锯齿（-6/0/+5 cents），谐波至 3.2kHz，FFT 1kHz 低通，提前 0.1s 叠入
    for b, (notes, _) in enumerate(progression):
        start_s = max(0.0, b * bar_sec - (0.10 if b > 0 else 0.0))
        dur_s = bar_sec + (0.65 if b < n_bars - 1 else 0.10)
        i0 = int(round(start_s * sr))
        ln = min(int(round(dur_s * sr)), n_samples - i0)
        if ln <= 0:
            continue
        t = np.arange(ln, dtype=np.float64) / sr
        env = np.ones(ln, dtype=np.float64)
        atk_n = min(ln, int(round(0.42 * sr)))
        rel_n = min(ln, int(round(0.80 * sr)))
        if atk_n > 1:
            env[:atk_n] *= 0.5 - 0.5 * np.cos(np.pi * np.arange(atk_n) / atk_n)
        if rel_n > 1:
            env[-rel_n:] *= 0.5 + 0.5 * np.cos(np.pi * np.arange(rel_n) / rel_n)
        lfo = 0.90 + 0.10 * np.sin(2.0 * np.pi * t / bar_sec)
        sig_l = np.zeros(ln, dtype=np.float64)
        sig_r = np.zeros(ln, dtype=np.float64)
        for ni, m in enumerate(notes):
            f0 = midi_to_hz(m)
            for cents, pan in ((-6.0, 0.35), (0.0, 0.5), (5.0, 0.65)):
                f = f0 * (2.0 ** (cents / 1200.0))
                max_k = max(1, min(14, int(3200.0 / f)))
                osc = np.zeros(ln, dtype=np.float64)
                for k in range(1, max_k + 1):
                    ph = rng.uniform(0, 2 * np.pi)
                    osc += (k ** -1.35) * np.sin(2.0 * np.pi * f * k * t + ph)
                sig_l += osc * (1.0 - pan)
                sig_r += osc * pan
        sig_l = fft_bandpass(sig_l, sr, high_hz=1000.0) * env * lfo * 0.042
        sig_r = fft_bandpass(sig_r, sr, high_hz=1000.0) * env * lfo * 0.042
        pad[i0:i0 + ln, 0] += sig_l
        pad[i0:i0 + ln, 1] += sig_r

    # 2. 主旋律卡林巴拨弦 + 附点八分乒乓延迟
    hook_main = [
        (0, 72, 1.0), (3, 75, 0.60), (4, 79, 0.78), (6, 72, 0.55),
        (8, 75, 0.86), (10, 72, 0.56), (11, 67, 0.50), (12, 72, 0.70),
        (14, 79, 0.64), (15, 75, 0.46),
    ]
    hook_end = [
        (0, 72, 1.0), (2, 75, 0.62), (4, 79, 0.80), (6, 84, 0.88),
        (8, 79, 0.70), (10, 75, 0.56), (12, 72, 0.66), (14, 79, 0.52),
    ]
    pluck_dry = np.zeros((n_samples, 2), dtype=np.float64)
    note_len = int(round(0.42 * sr))
    nt = np.arange(note_len, dtype=np.float64) / sr
    for b in range(n_bars):
        pattern = hook_end if b == n_bars - 1 else hook_main
        for step, midi, vel in pattern:
            i0 = int(round((b * bar_sec + step * step_sec) * sr))
            ln = min(note_len, n_samples - i0)
            if ln <= 0:
                continue
            t = nt[:ln]
            f = midi_to_hz(midi)
            s = (
                1.00 * np.sin(2.0 * np.pi * f * t) * np.exp(-t / 0.13)
                + 0.42 * np.sin(2.0 * np.pi * 2 * f * t) * np.exp(-t / 0.07)
                + 0.17 * np.sin(2.0 * np.pi * 3 * f * t) * np.exp(-t / 0.045)
                + 0.07 * np.sin(2.0 * np.pi * 5 * f * t) * np.exp(-t / 0.025)
            )
            atk = min(ln, int(0.004 * sr))
            if atk > 1:
                s[:atk] *= np.linspace(0.0, 1.0, atk)
            s *= vel * 0.17
            pan = 0.45 if (step % 4 == 0) else 0.55
            pluck_dry[i0:i0 + ln, 0] += s * (1.0 - pan)
            pluck_dry[i0:i0 + ln, 1] += s * pan
    pluck += pluck_dry
    delay_s = int(round(step_sec * 3.0 * sr))
    fb = 0.36
    for tap in range(1, 6):
        off = tap * delay_s
        if off >= n_samples:
            break
        pan = 0.5 + (0.55 if tap % 2 == 1 else -0.55) * 0.5
        mono = 0.5 * (pluck_dry[:n_samples - off, 0] + pluck_dry[:n_samples - off, 1]) * fb
        pluck[off:, 0] += mono * (1.0 - pan)
        pluck[off:, 1] += mono * pan
        fb *= 0.5

    # 3. 贝斯：根音正弦 + 2/3/4 次谐波 + tanh 饱和
    for b, (_, root) in enumerate(progression):
        steps = (0, 10) if (b == 0 or b == n_bars - 1) else (0, 6, 10, 14)
        f = midi_to_hz(root)
        for idx, st in enumerate(steps):
            nxt = steps[idx + 1] if idx + 1 < len(steps) else 16
            dur_s = min(0.55, (nxt - st) * step_sec * 0.92)
            i0 = int(round((b * bar_sec + st * step_sec) * sr))
            ln = min(int(round(dur_s * sr)), n_samples - i0)
            if ln <= 0:
                continue
            t = np.arange(ln, dtype=np.float64) / sr
            raw = (
                1.00 * np.sin(2.0 * np.pi * f * t)
                + 0.36 * np.sin(2.0 * np.pi * 2 * f * t)
                + 0.16 * np.sin(2.0 * np.pi * 3 * f * t)
                + 0.08 * np.sin(2.0 * np.pi * 4 * f * t)
            )
            sig = np.tanh(raw * 1.35) * np.exp(-t / 0.36) * 0.23
            atk = min(ln, int(0.008 * sr))
            if atk > 1:
                sig[:atk] *= np.linspace(0.0, 1.0, atk)
            bass[i0:i0 + ln, 0] += sig
            bass[i0:i0 + ln, 1] += sig

    # 4. 鼓组（Kick / Clap / Hats）
    kick_len = int(round(0.42 * sr))
    kt = np.arange(kick_len, dtype=np.float64) / sr
    k_phase = 2.0 * np.pi * (46.0 * kt + 92.0 * 0.026 * (1.0 - np.exp(-kt / 0.026)))
    kick_wave = np.sin(k_phase) * np.exp(-kt / 0.12)
    kick_wave[:int(0.003 * sr)] *= np.linspace(0, 1, int(0.003 * sr))

    for b in range(n_bars):
        k_steps = (0, 8) if b == 0 else (0, 4, 8, 12)
        k_gain = 0.42 if b == 0 else 0.50
        for st in k_steps:
            i0 = int(round((b * bar_sec + st * step_sec) * sr))
            kick_positions.append(i0)
            ln = min(kick_len, n_samples - i0)
            if ln > 0:
                kick_bus[i0:i0 + ln, 0] += kick_wave[:ln] * k_gain
                kick_bus[i0:i0 + ln, 1] += kick_wave[:ln] * k_gain

        # Clap（第 2 小节起 2/4 拍）
        if b >= 1:
            for st in (4, 12):
                i0 = int(round((b * bar_sec + st * step_sec) * sr))
                cl_len = int(round(0.18 * sr))
                ln = min(cl_len, n_samples - i0)
                if ln <= 0:
                    continue
                t = np.arange(ln, dtype=np.float64) / sr
                nz = rng.standard_normal(ln)
                cl_env = (
                    np.exp(-t / 0.008)
                    + 0.8 * np.exp(-np.maximum(0.0, t - 0.010) / 0.010) * (t >= 0.010)
                    + 0.9 * np.exp(-np.maximum(0.0, t - 0.021) / 0.042) * (t >= 0.021)
                )
                cl = fft_bandpass(nz * cl_env, sr, low_hz=900.0, high_hz=6000.0) * 0.24
                body = np.sin(2.0 * np.pi * 190.0 * t) * np.exp(-t / 0.032) * 0.08
                perc[i0:i0 + ln, 0] += (cl + body) * 0.96
                perc[i0:i0 + ln, 1] += (cl + body) * 1.04

        # Hi-hats
        for st in range(16):
            if st in (2, 6, 10, 14):
                g, dec = 0.14, 0.030
            elif st in (3, 7, 11, 15):
                g, dec = 0.055, 0.020
            elif b >= 2 and st in (0, 4, 8, 12):
                g, dec = 0.045, 0.018
            else:
                continue
            i0 = int(round((b * bar_sec + st * step_sec) * sr))
            h_len = int(round(0.08 * sr))
            ln = min(h_len, n_samples - i0)
            if ln <= 0:
                continue
            t = np.arange(ln, dtype=np.float64) / sr
            hh = fft_bandpass(rng.standard_normal(ln), sr, low_hz=6800.0) * np.exp(-t / dec) * g
            pan = 0.56 if (st % 2 == 0) else 0.44
            perc[i0:i0 + ln, 0] += hh * (1.0 - pan)
            perc[i0:i0 + ln, 1] += hh * pan

    # 5. 转场点缀（Swell / Riser / Final Boom）
    for target_bar in (1, n_bars - 1):
        if target_bar >= n_bars:
            continue
        sw_len = int(round(min(1.067, bar_sec * 0.5) * sr))
        i0 = max(0, int(round(target_bar * bar_sec * sr)) - sw_len)
        ln = min(sw_len, n_samples - i0)
        if ln > 0:
            t = np.linspace(0.0, 1.0, ln)
            sw = fft_bandpass(rng.standard_normal(ln), sr, low_hz=800.0, high_hz=5500.0) * (t ** 2.2) * 0.11
            fx[i0:i0 + ln, 0] += sw
            fx[i0:i0 + ln, 1] += sw
    if n_bars >= 3:
        r_len = int(round(bar_sec * 0.5 * sr))
        i0 = max(0, int(round((n_bars - 1) * bar_sec * sr)) - r_len)
        ln = min(r_len, n_samples - i0)
        if ln > 0:
            t = np.arange(ln, dtype=np.float64) / sr
            f_inst = midi_to_hz(65.0) * (2.0 ** (t / max(t[-1], 1e-6)))
            riser = np.sin(2.0 * np.pi * np.cumsum(f_inst) / sr) * ((t / max(t[-1], 1e-6)) ** 1.8) * 0.09
            fx[i0:i0 + ln, 0] += riser
            fx[i0:i0 + ln, 1] += riser
        # Final bar downbeat boom
        b0 = int(round((n_bars - 1) * bar_sec * sr))
        bl = min(int(round(0.9 * sr)), n_samples - b0)
        if bl > 0:
            t = np.arange(bl, dtype=np.float64) / sr
            boom = np.sin(2.0 * np.pi * 42.0 * t) * np.exp(-t / 0.35) * 0.24
            fx[b0:b0 + bl, 0] += boom
            fx[b0:b0 + bl, 1] += boom

    # 6. 合成混响（1.9s 指数衰减，预延迟 25ms，280–4200Hz 带通）
    rev_send = pad * 0.65 + pluck * 0.70 + perc * 0.25 + fx * 0.50
    ir_len = int(round(1.9 * sr))
    ir_t = np.arange(ir_len, dtype=np.float64) / sr
    pre = int(round(0.025 * sr))
    rev_wet = np.zeros_like(rev_send)
    n_fft = 1 << (n_samples + ir_len - 1).bit_length()
    for ch in range(2):
        ir = np.zeros(ir_len, dtype=np.float64)
        ir[pre:] = rng.standard_normal(ir_len - pre) * np.exp(-ir_t[:ir_len - pre] / 0.40)
        ir = fft_bandpass(ir, sr, low_hz=280.0, high_hz=4200.0)
        ir /= (np.linalg.norm(ir) + 1e-9)
        conv = np.fft.irfft(np.fft.rfft(rev_send[:, ch], n_fft) * np.fft.rfft(ir, n_fft), n=n_fft)[:n_samples]
        rev_wet[:, ch] = conv * 0.38

    # 7. 侧链闪避（底鼓对 pad 压 30%，bass 压 24%，τ=0.105s）
    duck_env = np.zeros(n_samples, dtype=np.float64)
    sc_len = int(round(0.35 * sr))
    sc_curve = np.exp(-np.arange(sc_len, dtype=np.float64) / (0.105 * sr))
    for pos in kick_positions:
        ln = min(sc_len, n_samples - pos)
        if ln > 0:
            duck_env[pos:pos + ln] = np.maximum(duck_env[pos:pos + ln], sc_curve[:ln])
    pad *= (1.0 - 0.30 * duck_env)[:, None]
    bass *= (1.0 - 0.24 * duck_env)[:, None]

    # 8. 混音 + 轻软拐点母带（仅 >0.72 做 tanh 软拐点，保住鼓点动态）
    mix = pad + pluck + bass + kick_bus + perc + fx + rev_wet
    peak = float(np.max(np.abs(mix))) + 1e-9
    mix = mix * (0.80 / peak)
    over = np.abs(mix) > 0.72
    mix[over] = np.sign(mix[over]) * (0.72 + 0.20 * np.tanh((np.abs(mix[over]) - 0.72) / 0.20))

    # 首 30ms 淡入 + 最后 0.75s 余弦淡出（与画面严格同步）
    fi = min(n_samples, int(round(0.030 * sr)))
    fo = min(n_samples, int(round(0.750 * sr)))
    if fi > 1:
        mix[:fi] *= np.linspace(0.0, 1.0, fi)[:, None]
    if fo > 1:
        mix[-fo:] *= (0.5 + 0.5 * np.cos(np.pi * np.arange(fo) / fo))[:, None]

    pcm = np.clip(mix * 32767.0, -32768, 32767).astype(np.int16)
    return pcm


def write_wav(path, pcm, sr=48000):
    with wave.open(path, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


def render_ken_burns_shot(ff, shot, shot_idx, bar_frames, width, height, work_dir):
    raw_dir = os.path.join(work_dir, f"raw_{shot_idx:02d}")
    os.makedirs(raw_dir, exist_ok=True)
    start = max(0.0, float(shot.get("start", 0.0)))
    end = float(shot.get("end", start + bar_frames / 30.0))
    dur = max(0.3, end - start)
    target_dur = bar_frames / 30.0
    # 若稳定区间略短于 1 小节，轻度降速（最低 0.92x）或补末帧，保证无明显卡顿
    pts_mult = 1.0
    if dur < target_dur and dur >= target_dur * 0.88:
        pts_mult = min(1.08, target_dur / dur)

    vf_parts = []
    if abs(pts_mult - 1.0) > 0.005:
        vf_parts.append(f"setpts={pts_mult:.5f}*PTS")
    vf_parts.append(f"fps=30,scale={width}:{height}:force_original_aspect_ratio=increase:flags=lanczos,crop={width}:{height}")
    run_cmd([
        ff, "-y", "-ss", f"{start:.4f}", "-t", f"{max(dur, target_dur):.4f}",
        "-i", shot["video"],
        "-vf", ",".join(vf_parts),
        "-frames:v", str(bar_frames),
        os.path.join(raw_dir, "%04d.png"),
    ])

    files = sorted(f for f in os.listdir(raw_dir) if f.endswith(".png"))
    if not files:
        raise RuntimeError(f"第 {shot_idx + 1} 镜未抽出任何帧：{shot['video']} [{start}..{end}]")
    while len(files) < bar_frames:
        files.append(files[-1])
    files = files[:bar_frames]

    z0 = float(shot.get("zoomStart", 1.00 if shot_idx % 2 == 0 else 1.08))
    z1 = float(shot.get("zoomEnd", 1.08 if shot_idx % 2 == 0 else 1.00))
    cx = min(0.85, max(0.15, float(shot.get("cx", 0.50))))
    cy = min(0.85, max(0.15, float(shot.get("cy", 0.48))))

    seq_dir = os.path.join(work_dir, "seq")
    os.makedirs(seq_dir, exist_ok=True)
    base_frame_idx = shot_idx * bar_frames

    for i, fn in enumerate(files):
        k = 0.5 - 0.5 * math.cos(math.pi * i / max(1, bar_frames - 1))
        z = max(1.0, z0 + (z1 - z0) * k)
        crop_w = width / z
        crop_h = height / z
        left = min(max(0.0, cx * width - crop_w / 2.0), max(0.0, width - crop_w))
        top = min(max(0.0, cy * height - crop_h / 2.0), max(0.0, height - crop_h))
        # PIL AFFINE: dst (x, y) -> src (a*x + b*y + c, d*x + e*y + f)
        inv_z = 1.0 / z
        img = Image.open(os.path.join(raw_dir, fn)).convert("RGB")
        out_img = img.transform(
            (width, height),
            Image.AFFINE,
            (inv_z, 0.0, left, 0.0, inv_z, top),
            resample=Image.BICUBIC,
        )
        out_img.save(os.path.join(seq_dir, f"{base_frame_idx + i:04d}.png"), compress_level=1)


def cmd_render(args):
    ff = get_ffmpeg()
    with open(args.plan, "r", encoding="utf-8") as f:
        plan = json.load(f)

    shots = plan.get("shots") or []
    if not shots:
        raise RuntimeError("plan.json 缺少 shots 数组")

    width = int(plan.get("width", 1080))
    height = int(plan.get("height", 1440))
    bar_frames = int(plan.get("barFrames", 64))
    title = str(plan.get("title", "商品主图视频")).strip()
    n_bars = len(shots)
    total_frames = n_bars * bar_frames
    total_dur = total_frames / 30.0
    bar_sec = bar_frames / 30.0

    work_dir = args.work_dir
    if os.path.exists(os.path.join(work_dir, "seq")):
        shutil.rmtree(os.path.join(work_dir, "seq"), ignore_errors=True)
    os.makedirs(work_dir, exist_ok=True)

    # 1. 并发处理所有分镜（抽帧 + Ken Burns 运镜）
    append_task_log(args.store_file, args.task_id, f"开始渲染 {n_bars} 镜（{total_dur:.2f}s · {width}×{height} 30fps）：Ken Burns 运镜抽帧中…", step_index=2)
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, n_bars)) as ex:
        futs = [
            ex.submit(render_ken_burns_shot, ff, sh, idx, bar_frames, width, height, work_dir)
            for idx, sh in enumerate(shots)
        ]
        for fut in futs:
            fut.result()

    # 2. 原创配乐合成 + 两遍 loudnorm (-14 LUFS / TP -1.0)
    append_task_log(args.store_file, args.task_id, "运镜帧完成：正在合成 48kHz 原创轻电子配乐并执行两遍 -14 LUFS 响度标准化…", step_index=2)
    raw_wav = os.path.join(work_dir, "music_raw.wav")
    final_wav = os.path.join(work_dir, "music_final.wav")
    pcm = synthesize_soundtrack(n_bars=n_bars, bar_sec=bar_sec, sr=48000)
    write_wav(raw_wav, pcm, sr=48000)

    p1 = run_cmd([
        ff, "-y", "-i", raw_wav,
        "-af", "loudnorm=I=-14:TP=-1.0:LRA=9:print_format=json",
        "-f", "null", "-"
    ], check=False)
    m_ln = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", p1.stderr or "", re.S)
    if m_ln:
        ln_data = json.loads(m_ln.group(0))
        ln_filter = (
            f"loudnorm=I=-14:TP=-1.0:LRA=9:linear=true"
            f":measured_I={ln_data['input_i']}:measured_TP={ln_data['input_tp']}"
            f":measured_LRA={ln_data['input_lra']}:measured_thresh={ln_data['input_thresh']}"
            f":offset={ln_data['target_offset']}"
        )
        run_cmd([ff, "-y", "-i", raw_wav, "-af", ln_filter, "-ar", "48000", "-ac", "2", final_wav])
    else:
        shutil.copyfile(raw_wav, final_wav)

    # 3. 固定调色链 + 0.75s 淡出 + bt709 封装编码
    append_task_log(args.store_file, args.task_id, "配乐就绪：正在执行固定调色 + bt709 H.264 High CRF 17 封装编码…", step_index=2)
    fade_st = max(0.1, total_dur - 0.75)
    vf = (
        "eq=contrast=1.05:brightness=0.005:gamma=0.985,"
        "vibrance=intensity=0.11,"
        "colortemperature=temperature=6800:mix=0.55,"
        "unsharp=5:5:0.45:5:5:0,"
        "vignette=angle=PI/5.4,"
        f"fade=t=out:st={fade_st:.4f}:d=0.75,"
        "format=rgb24,scale=out_color_matrix=bt709:out_range=limited,"
        "format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=limited"
    )
    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    run_cmd([
        ff, "-y",
        "-framerate", "30",
        "-i", os.path.join(work_dir, "seq", "%04d.png"),
        "-i", final_wav,
        "-vf", vf,
        "-r", "30",
        "-c:v", "libx264", "-preset", "slow", "-crf", "17",
        "-profile:v", "high", "-level", "4.0", "-g", "60", "-bf", "2",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
        "-t", f"{total_dur:.4f}",
        "-movflags", "+faststart", "-shortest",
        "-metadata", f"title={title}",
        "-metadata", f"comment={width}x{height} 30fps 原创配乐 无字幕无配音",
        args.output,
    ])

    # 4. 自动验收（ebur128 响度 + 2fps 全片验收接触表）
    verify_sheet = os.path.join(work_dir, "verify_2fps.jpg")
    run_cmd([
        ff, "-y", "-i", args.output,
        "-vf", "fps=2,scale=220:-2,tile=6x5",
        "-frames:v", "1", "-q:v", "3", verify_sheet,
    ], check=False)
    eb = run_cmd([ff, "-i", args.output, "-af", "ebur128=peak=true", "-f", "null", "-"], check=False)
    eb_text = eb.stderr or ""
    sum_idx = eb_text.rfind("Summary:")
    eb_tail = eb_text[sum_idx:] if sum_idx >= 0 else eb_text
    m_i_all = re.findall(r"I:\s*(-?[\d.]+)\s*LUFS", eb_tail)
    m_tp_all = re.findall(r"Peak:\s*(-?[\d.]+)\s*dBFS", eb_tail)

    lufs_val = float(m_i_all[-1]) if m_i_all else None
    tp_val = float(m_tp_all[-1]) if m_tp_all else None
    size_mb = round(os.path.getsize(args.output) / (1024 * 1024), 2)
    append_task_log(
        args.store_file,
        args.task_id,
        f"成片验收就绪：{width}×{height} 30fps · {total_dur:.2f}s · {size_mb}MB · LUFS {lufs_val} / TP {tp_val} dBFS，正在组装商品卡…",
        step_index=3,
    )

    print(json.dumps({
        "ok": True,
        "output": args.output,
        "sizeMB": size_mb,
        "duration": round(total_dur, 3),
        "frames": total_frames,
        "resolution": f"{width}x{height}",
        "bpm": round(7200.0 / bar_frames, 2),
        "lufs": lufs_val,
        "truePeakDbfs": tp_val,
        "verifySheet": verify_sheet if os.path.exists(verify_sheet) else "",
    }, ensure_ascii=False, indent=2))


def main():
    parser = argparse.ArgumentParser(description="电商主图视频确定性剪辑与原创配乐工具")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_probe = sub.add_parser("probe")
    p_probe.add_argument("--videos", nargs="+", required=True)
    p_probe.add_argument("--work-dir", required=True)
    p_probe.add_argument("--task-id", default="")
    p_probe.add_argument("--store-file", default="")

    p_render = sub.add_parser("render")
    p_render.add_argument("--plan", required=True)
    p_render.add_argument("--output", required=True)
    p_render.add_argument("--work-dir", required=True)
    p_render.add_argument("--task-id", default="")
    p_render.add_argument("--store-file", default="")

    args = parser.parse_args()
    if args.cmd == "probe":
        cmd_probe(args)
    elif args.cmd == "render":
        cmd_render(args)


if __name__ == "__main__":
    main()
