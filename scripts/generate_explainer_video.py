"""Generate a 5-minute (~300s) 1280x720 animated explainer video for KYBER with synchronized narration.

Outputs:
  KYBER_5Min_Explainer.mp4 (project root)
"""

from __future__ import annotations

import asyncio
import json
import math
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import imageio_ffmpeg
import numpy as np
from PIL import Image, ImageDraw, ImageFont

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = PROJECT_ROOT / "data"
OUT_VIDEO = PROJECT_ROOT / "KYBER_5Min_Explainer.mp4"

W, H = 1280, 720
FPS = 20
VOICE = "en-US-AndrewNeural"

# Palette matching KYBER Liquid Glass dark-space UI
BG_TOP = np.array([7, 11, 20], dtype=np.float32)
BG_BOT = np.array([3, 5, 10], dtype=np.float32)
C_CYAN = (56, 189, 248)
C_EMERALD = (16, 185, 129)
C_AMBER = (245, 158, 11)
C_RED = (239, 68, 68)
C_PURPLE = (168, 85, 247)
C_WHITE = (248, 250, 252)
C_MUTED = (148, 163, 184)
C_SUB = (203, 213, 225)
C_PANEL = (14, 20, 34)
C_BORDER = (46, 62, 90)


def _load_font(size: int, bold: bool = False, mono: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    win_fonts = Path("C:/Windows/Fonts")
    candidates = []
    if mono:
        candidates = ["consolab.ttf" if bold else "consola.ttf", "CascadiaMono.ttf"]
    elif bold:
        candidates = ["segoeuib.ttf", "arialbd.ttf", "calibrib.ttf"]
    else:
        candidates = ["segoeui.ttf", "arial.ttf", "calibri.ttf"]
    for name in candidates:
        p = win_fonts / name
        if p.exists():
            return ImageFont.truetype(str(p), size)
    return ImageFont.load_default()


FONT_KICKER = _load_font(16, bold=True, mono=True)
FONT_H1 = _load_font(42, bold=True)
FONT_H2 = _load_font(28, bold=True)
FONT_H3 = _load_font(21, bold=True)
FONT_BODY = _load_font(19)
FONT_SMALL = _load_font(15)
FONT_MONO = _load_font(16, mono=True)
FONT_MONO_LG = _load_font(24, bold=True, mono=True)


def _ease_out(x: float) -> float:
    x = max(0.0, min(1.0, x))
    return 1.0 - (1.0 - x) ** 3


def _make_base_bg() -> Image.Image:
    y = np.linspace(0.0, 1.0, H, dtype=np.float32)[:, None, None]
    arr = BG_TOP[None, None, :] * (1.0 - y) + BG_BOT[None, None, :] * y
    arr = np.repeat(arr, W, axis=1).astype(np.uint8)
    img = Image.fromarray(arr, mode="RGB")
    draw = ImageDraw.Draw(img)
    # Subtle starfield seeded deterministically
    rng = np.random.default_rng(42)
    for _ in range(130):
        sx = int(rng.integers(0, W))
        sy = int(rng.integers(0, H))
        br = int(rng.integers(75, 200))
        r = 1 if rng.random() < 0.85 else 2
        draw.ellipse((sx - r, sy - r, sx + r, sy + r), fill=(br, min(255, br + 15), min(255, br + 35)))
    # Top subtle radial highlight
    for rad, col in [(260, (18, 32, 58)), (170, (22, 42, 74))]:
        pass
    return img


BASE_BG = _make_base_bg()


def _glass_box(draw: ImageDraw.ImageDraw, xy: tuple[int, int, int, int], outline=C_BORDER, fill=C_PANEL, radius: int = 18, width: int = 2) -> None:
    draw.rounded_rectangle(xy, radius=radius, fill=fill, outline=outline, width=width)


def _header(draw: ImageDraw.ImageDraw, kicker: str, title: str, step_num: str, subtitle: str = "") -> None:
    # Subtle top bar
    draw.text((54, 34), f"KYBER  ·  {kicker}", font=FONT_KICKER, fill=C_CYAN)
    draw.rounded_rectangle((W - 180, 28, W - 54, 62), radius=16, fill=(20, 34, 56), outline=C_CYAN, width=1)
    draw.text((W - 156, 36), step_num, font=FONT_KICKER, fill=C_WHITE)
    draw.text((54, 60), title, font=FONT_H1, fill=C_WHITE)
    if subtitle:
        draw.text((54, 114), subtitle, font=FONT_BODY, fill=C_SUB)


def _footer_progress(draw: ImageDraw.ImageDraw, global_frac: float, act_label: str, total_dur: float = 300.0) -> None:
    draw.line((54, H - 46, W - 54, H - 46), fill=(32, 44, 68), width=4)
    px = int(54 + (W - 108) * max(0.0, min(1.0, global_frac)))
    draw.line((54, H - 46, px, H - 46), fill=C_CYAN, width=4)
    draw.ellipse((px - 5, H - 51, px + 5, H - 41), fill=C_WHITE)
    draw.text((54, H - 32), act_label, font=FONT_SMALL, fill=C_MUTED)
    elapsed_s = int(round(global_frac * total_dur))
    total_s = int(round(total_dur))
    draw.text((W - 168, H - 32), f"{elapsed_s // 60}:{elapsed_s % 60:02d} / {total_s // 60}:{total_s % 60:02d}", font=FONT_SMALL, fill=C_MUTED)


def _load_demo_metrics() -> dict[str, Any]:
    demo = json.loads((DATA_DIR / "cache" / "demo_results.json").read_text(encoding="utf-8"))
    bench = json.loads((DATA_DIR / "benchmarks.json").read_text(encoding="utf-8"))
    eval_rep = json.loads((DATA_DIR / "adaption_eval_report.json").read_text(encoding="utf-8"))
    trainer = json.loads((DATA_DIR / "kyber-autoscientist-checkpoint" / "trainer_state.json").read_text(encoding="utf-8"))
    return {"demo": demo, "bench": bench, "eval": eval_rep, "trainer": trainer}


ASSETS = _load_demo_metrics()


# ==================== SCENES ====================
def draw_scene_1(img: Image.Image, draw: ImageDraw.ImageDraw, t: float, dur: float) -> None:
    """Opening Hook: Orbiting Planet + Limb-Darkened Star + Live Transit Dip."""
    p = t / dur
    _header(draw, "01 · THE CHALLENGE", "Finding 176 ppm Shadows in Stellar Noise", "PART 1 / 8",
            "When an Earth-sized planet crosses its star, brightness drops by less than 0.02%.")

    # Left visual: Star & orbiting planet
    _glass_box(draw, (54, 158, 560, 636), outline=(45, 70, 108))
    cx, cy, sr = 307, 365, 118
    # Soft glow
    for rad, col in [(165, (36, 28, 18)), (142, (62, 46, 24)), (128, (96, 70, 32))]:
        draw.ellipse((cx - rad, cy - rad, cx + rad, cy + rad), fill=col)
    # Limb darkened disc layers
    for i in range(18):
        f = 1.0 - i / 18.0
        rr = int(sr * (1.0 - i * 0.045))
        c_r = int(255 * (0.55 + 0.45 * math.sqrt(f)))
        c_g = int(195 * (0.42 + 0.58 * math.sqrt(f)))
        c_b = int(95 * (0.25 + 0.75 * math.sqrt(f)))
        draw.ellipse((cx - rr, cy - rr, cx + rr, cy + rr), fill=(c_r, c_g, c_b))

    # Transit chord line
    draw.line((94, cy, 520, cy), fill=(80, 110, 145), width=2)
    # Moving planet across star across multiple transits
    cyc = (p * 1.8) % 1.0
    px = int(94 + cyc * 426)
    pr = 16
    draw.ellipse((px - pr, cy - pr, px + pr, cy + pr), fill=(8, 12, 22), outline=C_CYAN, width=2)
    draw.text((80, 178), "STAR: KEPLER-10 (G-STAR)", font=FONT_KICKER, fill=C_MUTED)
    draw.text((80, 560), "Kepler-10 b · 1.45 Re · P = 0.8375 d", font=FONT_H3, fill=C_WHITE)
    draw.text((80, 592), "Transit depth δ ≈ (Rp / R_star)² = 176.4 ppm", font=FONT_MONO, fill=C_CYAN)

    # Right visual: Live Light Curve animated sweep
    _glass_box(draw, (590, 158, 1226, 636), outline=(45, 70, 108))
    draw.text((618, 180), "OBSERVED BRIGHTNESS OVER TIME", font=FONT_KICKER, fill=C_CYAN)
    gx0, gx1, gy0, gy1 = 626, 1190, 236, 515
    draw.line((gx0, gy1, gx1, gy1), fill=C_BORDER, width=2)
    draw.line((gx0, gy0, gx0, gy1), fill=C_BORDER, width=2)

    pts_raw = []
    pts_clean = []
    n_pts = 160
    cutoff = max(2, int(_ease_out(min(1.0, p * 1.15)) * n_pts))
    for i in range(cutoff):
        u = i / (n_pts - 1)
        x = int(gx0 + u * (gx1 - gx0))
        # Starspot wave + flare + subtle transit dips at u=0.28 and u=0.72
        wave = 26 * math.sin(u * 9.0) + 14 * math.cos(u * 17.0)
        flare = -48 * math.exp(-((u - 0.50) / 0.015) ** 2)
        dip = 0.0
        for center in (0.28, 0.72):
            if abs(u - center) < 0.04:
                dip = 54.0 * (1.0 - ((u - center) / 0.04) ** 2)
        y_raw = int(330 + wave + flare + dip)
        y_clean = int(435 + dip * 1.15)
        pts_raw.append((x, y_raw))
        pts_clean.append((x, y_clean))
    if len(pts_raw) >= 2:
        draw.line(pts_raw, fill=C_AMBER, width=3)
    if len(pts_clean) >= 2:
        draw.line(pts_clean, fill=C_EMERALD, width=3)

    draw.text((626, 250), "Raw Flux (spots + flares + drift)", font=FONT_SMALL, fill=C_AMBER)
    draw.text((626, 405), "True Planetary Signal Hidden Underneath", font=FONT_SMALL, fill=C_EMERALD)
    draw.text((618, 548), "KYBER asks 3 questions for every star:", font=FONT_H3, fill=C_WHITE)
    draw.text((618, 582), "1) Is there a repeating dip?   2) Is it a real planet?   3) Can we prove it?", font=FONT_BODY, fill=C_CYAN)


def draw_scene_2(img: Image.Image, draw: ImageDraw.ImageDraw, t: float, dur: float) -> None:
    """Uniqueness 1: Transit-Safe Cleaning vs Naive Smoothing (Real Kepler-10 data)."""
    p = t / dur
    _header(draw, "02 · UNIQUENESS #1", "Transit-Safe Cleaning Protects Real Dips", "PART 2 / 8",
            "Blind rolling medians flatten small planet transits; KYBER masks predicted transits first.")

    k10 = ASSETS["demo"]["Kepler-10"]
    dc = k10["depth_comparison"]
    k_ppm = float(dc["kyber_depth_ppm"])
    n_ppm = float(dc["naive_depth_ppm"])

    # Left panel: Masked Biweight Animation
    _glass_box(draw, (54, 158, 622, 636), outline=C_EMERALD)
    draw.text((82, 180), "KYBER TRANSIT-MASKED BIWEIGHT", font=FONT_KICKER, fill=C_EMERALD)
    draw.text((82, 208), f"Preserved: {k_ppm:.1f} ppm (100% intact)", font=FONT_H2, fill=C_WHITE)

    # Phase dip animation
    gx0, gx1, base_y = 95, 580, 320
    # Mask highlight window
    mask_alpha_w = int(_ease_out(min(1.0, p * 2.0)) * 90)
    if mask_alpha_w > 4:
        draw.rectangle((338 - mask_alpha_w, 265, 338 + mask_alpha_w, 535), fill=(16, 68, 56), outline=C_EMERALD, width=1)
        draw.text((275, 272), "MASKED WINDOW", font=FONT_KICKER, fill=C_EMERALD)

    pts_k = []
    for i in range(120):
        u = (i / 119.0) * 2 - 1.0
        x = int(gx0 + (i / 119.0) * (gx1 - gx0))
        dip = 165.0 * max(0.0, 1.0 - (u / 0.28) ** 4) if abs(u) < 0.28 else 0.0
        pts_k.append((x, int(base_y + dip)))
    draw.line((gx0, base_y, gx1, base_y), fill=(100, 120, 145), width=2)
    draw.line(pts_k, fill=C_EMERALD, width=4)
    draw.text((82, 558), "• Masks in-transit cadences before fitting stellar trend", font=FONT_SMALL, fill=C_SUB)
    draw.text((82, 586), "• Upward-only 3σ clipping removes flares, keeps transits", font=FONT_SMALL, fill=C_SUB)

    # Right panel: Naive Median comparison + Bar reveal
    _glass_box(draw, (658, 158, 1226, 636), outline=C_RED)
    draw.text((686, 180), "NAIVE UNMASKED SMOOTHING", font=FONT_KICKER, fill=C_RED)
    draw.text((686, 208), f"Eroded: {n_ppm:.1f} ppm ({100*n_ppm/k_ppm:.0f}% left)", font=FONT_H2, fill=C_WHITE)

    gx0b, gx1b, base_yb = 698, 1184, 320
    pts_n = []
    pts_bend = []
    for i in range(120):
        u = (i / 119.0) * 2 - 1.0
        x = int(gx0b + (i / 119.0) * (gx1b - gx0b))
        raw_d = 165.0 * max(0.0, 1.0 - (u / 0.28) ** 4) if abs(u) < 0.28 else 0.0
        bend = 48.0 * math.exp(-((u / 0.32) ** 2))
        pts_bend.append((x, int(base_yb + bend)))
        pts_n.append((x, int(base_yb + (raw_d - bend))))
    draw.line(pts_bend, fill=C_AMBER, width=3)
    draw.line(pts_n, fill=C_RED, width=4)
    draw.text((710, 272), "Trend dips INTO the transit!", font=FONT_KICKER, fill=C_AMBER)

    # Animated bar chart at bottom right
    bar_f = _ease_out(min(1.0, max(0.0, (p - 0.2) * 1.6)))
    draw.text((686, 472), "KEPLER-10 DEPTH COMPARISON", font=FONT_KICKER, fill=C_MUTED)
    draw.rounded_rectangle((686, 504, 686 + int(470 * bar_f), 536), radius=8, fill=C_EMERALD)
    draw.text((696, 510), f"KYBER Masked: {k_ppm:.1f} ppm", font=FONT_MONO, fill=(7, 11, 20) if bar_f > 0.3 else C_WHITE)
    naive_w = int(470 * (n_ppm / k_ppm) * bar_f)
    draw.rounded_rectangle((686, 548, 686 + max(8, naive_w), 580), radius=8, fill=C_RED)
    draw.text((696, 554), f"Naive Median: {n_ppm:.1f} ppm", font=FONT_MONO, fill=C_WHITE)


def draw_scene_3(img: Image.Image, draw: ImageDraw.ImageDraw, t: float, dur: float) -> None:
    """Complete End-to-End Pipeline Flow."""
    p = t / dur
    _header(draw, "03 · THE COMPLETE FLOW", "Eight-Stage Detection, Vetting & Scoring Pipeline", "PART 3 / 8",
            "Every stage is modular, auditable, and backed by astronomy physics.")

    stages = [
        ("1. Ingest", "Kepler / TESS / CSV", C_CYAN),
        ("2. Clean", "Masked Biweight", C_EMERALD),
        ("3. BLS -> TLS", "Dual Period Search", C_CYAN),
        ("4. batman", "Physical Transit Fit", C_AMBER),
        ("5. Vetting", "5 Physics Gates + β", C_RED),
        ("6. 1D-CNN", "201-bin Shape Prob", C_PURPLE),
        ("7. XGBoost", "Calibrated 0–100", C_EMERALD),
        ("8. Explain", "SHAP + LoRA Narrator", C_CYAN),
    ]

    active_idx = min(7, int(p * 8.4))
    # 2 rows x 4 cols flowchart with arrows
    box_w, box_h = 256, 132
    xs = [64, 366, 668, 970]
    ys = [180, 368]

    # Arrows
    for r in range(2):
        for c in range(3):
            x1 = xs[c] + box_w
            x2 = xs[c + 1]
            ym = ys[r] + box_h // 2
            done = (r * 4 + c) < active_idx
            col = C_CYAN if done else (55, 70, 95)
            draw.line((x1, ym, x2 - 8, ym), fill=col, width=3)
            draw.polygon([(x2, ym), (x2 - 12, ym - 7), (x2 - 12, ym + 7)], fill=col)
    # Row 1 -> Row 2 connector
    conn_col = C_CYAN if active_idx >= 4 else (55, 70, 95)
    draw.line((xs[3] + box_w // 2, ys[0] + box_h, xs[3] + box_w // 2, ys[0] + box_h + 26), fill=conn_col, width=3)
    draw.line((xs[3] + box_w // 2, ys[0] + box_h + 26, xs[0] + box_w // 2, ys[0] + box_h + 26), fill=conn_col, width=3)
    draw.line((xs[0] + box_w // 2, ys[0] + box_h + 26, xs[0] + box_w // 2, ys[1] - 6), fill=conn_col, width=3)

    for idx, (st_title, st_sub, st_col) in enumerate(stages):
        r, c = divmod(idx, 4)
        x0, y0 = xs[c], ys[r]
        is_active = idx == active_idx
        is_past = idx < active_idx
        outline = st_col if (is_active or is_past) else (48, 62, 86)
        fill = (22, 36, 58) if is_active else C_PANEL
        _glass_box(draw, (x0, y0, x0 + box_w, y0 + box_h), outline=outline, fill=fill, width=3 if is_active else 2)
        draw.text((x0 + 18, y0 + 20), st_title, font=FONT_H2, fill=st_col if (is_active or is_past) else C_WHITE)
        draw.text((x0 + 18, y0 + 66), st_sub, font=FONT_BODY, fill=C_SUB)

    # Bottom animated periodogram preview bar
    _glass_box(draw, (64, 532, 1226, 646), outline=C_BORDER)
    draw.text((90, 550), "DUAL SEARCH SPEED + REALISM", font=FONT_KICKER, fill=C_CYAN)
    draw.text((90, 580), "Fast BLS shortlists candidate periods cleanly  →  Limb-darkened TLS + batman extracts exact depth, b, and duration.", font=FONT_BODY, fill=C_WHITE)


def draw_scene_4(img: Image.Image, draw: ImageDraw.ImageDraw, t: float, dur: float) -> None:
    """Uniqueness 2: Physics Veto Unmasks EB Impostor (Real EB-Impostor-1)."""
    p = t / dur
    _header(draw, "04 · UNIQUENESS #2", "Physics Gets Veto Power Over Black-Box AI", "PART 4 / 8",
            "EB-Impostor-1 mimics a giant transit (76,738 ppm) — until KYBER checks Phase 0.5 & Odd/Even depths.")

    # Left: Binary animation
    _glass_box(draw, (54, 158, 610, 636), outline=C_RED)
    draw.text((80, 180), "ECLIPSING BINARY IMPOSTOR (KIC 1026032)", font=FONT_KICKER, fill=C_RED)
    cx, cy = 332, 330
    # Orbiting companion
    ang = p * math.pi * 4.0
    bx = int(cx + 125 * math.cos(ang))
    by = int(cy + 34 * math.sin(ang))
    draw.ellipse((cx - 135, cy - 42, cx + 135, cy + 42), outline=(70, 90, 120), width=2)
    # Primary star
    draw.ellipse((cx - 46, cy - 46, cx + 46, cy + 46), fill=(253, 224, 138))
    # Companion star with red halo
    draw.ellipse((bx - 24, by - 24, bx + 24, by + 24), outline=C_RED, width=3)
    draw.ellipse((bx - 16, by - 16, bx + 16, by + 16), fill=(251, 146, 60))

    # Secondary Eclipse folded curve at bottom left
    gx0, gx1, base_y = 95, 565, 465
    pts = []
    for i in range(120):
        u = i / 119.0
        x = int(gx0 + u * (gx1 - gx0))
        d1 = 92 * math.exp(-((u - 0.25) / 0.045) ** 2)
        d2 = 46 * math.exp(-((u - 0.75) / 0.045) ** 2)
        pts.append((x, int(base_y + d1 + d2)))
    draw.line(pts, fill=C_RED, width=3)
    draw.text((155, 578), "Primary Dip (0.0)", font=FONT_SMALL, fill=C_SUB)
    draw.text((385, 578), "Secondary Eclipse (0.5)!", font=FONT_SMALL, fill=C_RED)

    # Right: 5 Physics Gates checklist
    _glass_box(draw, (640, 158, 1226, 636), outline=(55, 72, 102))
    draw.text((668, 180), "KYBER'S 5 ASTROPHYSICS LIE-DETECTORS", font=FONT_KICKER, fill=C_CYAN)

    gates = [
        ("1. Odd / Even Depth Mismatch", "Rejects alternating deep/shallow binary cycles (>3σ)", True, "HARD"),
        ("2. Secondary Eclipse (Phase 0.5)", "Spots self-luminous companion occultation", True, "HARD"),
        ("3. Kepler 3rd Law Duration Ratio", "Duration vs stellar density ρ_star envelope [0.25, 1.65]", False, "HARD"),
        ("4. V-Shape vs U-Shape Geometry", "Grazing eclipses have sharp V bottoms (flat < 0.25)", True, "SOFT"),
        ("5. Period Alias Ratio (P/2, 2P, 3P)", "Ensures fundamental orbital period dominates", False, "SOFT"),
    ]
    n_show = min(5, int(p * 6.5) + 1)
    for i in range(n_show):
        name, desc, flagged, sev = gates[i]
        gy = 224 + i * 78
        col = C_RED if (flagged and sev == "HARD") else (C_AMBER if flagged else C_EMERALD)
        _glass_box(draw, (668, gy, 1198, gy + 66), outline=col, fill=(32, 16, 22) if flagged else (14, 28, 28), radius=12)
        badge = f"FLAG [{sev}]" if flagged else f"PASS [{sev}]"
        draw.text((686, gy + 10), name, font=FONT_H3, fill=C_WHITE)
        draw.text((1045, gy + 12), badge, font=FONT_KICKER, fill=col)
        draw.text((686, gy + 38), desc, font=FONT_SMALL, fill=C_SUB)


def draw_scene_5(img: Image.Image, draw: ImageDraw.ImageDraw, t: float, dur: float) -> None:
    """Hybrid Explainable AI & Zero Leakage (1D-CNN Grad-CAM + XGBoost + SHAP)."""
    p = t / dur
    _header(draw, "05 · EXPLAINABLE HYBRID AI", "Nine Physical Features, Zero Catalog Leakage", "PART 5 / 8",
            "Trained strictly without NASA koi_fpflag_* answer keys — every point of score is explainable via SHAP & Grad-CAM.")

    # Left: 9 features + Score Gauge
    _glass_box(draw, (54, 158, 600, 636), outline=C_PURPLE)
    draw.text((80, 180), "CALIBRATED SCORE + CNN GRAD-CAM", font=FONT_KICKER, fill=C_PURPLE)

    score_anim = int(_ease_out(min(1.0, p * 1.4)) * 100)
    cx, cy, rad = 327, 330, 105
    draw.arc((cx - rad, cy - rad, cx + rad, cy + rad), start=160, end=20, fill=(45, 58, 82), width=18)
    end_ang = 160 + (220 * score_anim / 100.0)
    draw.arc((cx - rad, cy - rad, cx + rad, cy + rad), start=160, end=end_ang, fill=C_EMERALD, width=18)
    draw.text((cx - 58, cy - 18), f"{score_anim}/100", font=FONT_H1, fill=C_WHITE)
    draw.text((cx - 88, cy + 36), "PLANET CANDIDATE", font=FONT_KICKER, fill=C_EMERALD)

    draw.text((82, 476), "9 Pure Measured Inputs (No NASA Clues):", font=FONT_H3, fill=C_WHITE)
    draw.text((82, 514), "• SNR, TLS SDE, Depth (ppm), Pont β red noise", font=FONT_BODY, fill=C_SUB)
    draw.text((82, 546), "• Odd/Even σ, Secondary σ, Duration Ratio", font=FONT_BODY, fill=C_SUB)
    draw.text((82, 578), "• Flat-Bottom Fraction & 201-bin 1D-CNN Prob", font=FONT_BODY, fill=C_CYAN)

    # Right: Animated SHAP bars
    _glass_box(draw, (630, 158, 1226, 636), outline=C_CYAN)
    draw.text((658, 180), "SHAP FEATURE DRIVERS (KEPLER-10 #1)", font=FONT_KICKER, fill=C_CYAN)
    shap_items = [
        ("flat_bottom_fraction", +3.9, C_EMERALD),
        ("cnn_prob", +2.2, C_EMERALD),
        ("beta_red_noise", -0.8, C_RED),
        ("odd_even_sigma", +0.35, C_EMERALD),
        ("duration_ratio", +0.32, C_EMERALD),
        ("secondary_sigma", +0.18, C_EMERALD),
    ]
    zero_x = 920
    draw.line((zero_x, 224, zero_x, 535), fill=C_BORDER, width=2)
    bar_scale = _ease_out(min(1.0, p * 1.5))
    for i, (lbl, val, col) in enumerate(shap_items):
        by = 236 + i * 48
        draw.text((658, by + 4), lbl, font=FONT_MONO, fill=C_WHITE)
        bw = int(abs(val) * 60 * bar_scale)
        if val >= 0:
            draw.rounded_rectangle((zero_x, by, zero_x + max(4, bw), by + 30), radius=6, fill=col)
        else:
            draw.rounded_rectangle((zero_x - max(4, bw), by, zero_x, by + 30), radius=6, fill=col)
    draw.text((658, 566), "Grad-CAM strips verify the 1D-CNN attends strictly to transit ingress/egress.", font=FONT_SMALL, fill=C_SUB)


def draw_scene_6(img: Image.Image, draw: ImageDraw.ImageDraw, t: float, dur: float) -> None:
    """Benchmarks, Generalization & Honest Uncertainty."""
    p = t / dur
    _header(draw, "06 · PROOF & HONEST SCIENCE", "Grouped Holdout, Injection Recovery & Mission Honesty", "PART 6 / 8",
            "Splits are strictly grouped by host star (kepid) with honest withholding on short TESS baselines.")

    bm = ASSETS["bench"]
    koi_pr = float(bm["koi_holdout"]["pr_auc"])
    inj_rec = 100.0 * float(bm["injection_recovery"]["recovery_rate_snr_ge_7_1"])
    kep_un = float(bm["unseen_generalization"]["kepler"]["pr_auc"])
    tess_un = float(bm["unseen_generalization"]["tess"]["pr_auc"])

    # Top 4 animated KPI tiles
    cards = [
        ("HELD-OUT KOI PR-AUC", f"{koi_pr:.4f}", "85.3% Prec · 90.8% Rec (38% base)", C_CYAN),
        ("INJECTION RECOVERY", f"{inj_rec:.1f}%", "SNR ≥ 7.1 across 10×10 grid", C_EMERALD),
        ("UNSEEN KEPLER PR-AUC", f"{kep_un:.4f}", "Raw unseen light curves", C_CYAN),
        ("TESS 1-SECTOR PR-AUC", f"{tess_un:.4f}", "Short ~27d -> Insufficient Evidence", C_AMBER),
    ]
    reveal = _ease_out(min(1.0, p * 1.5))
    for i, (k, v, sub, col) in enumerate(cards):
        x0 = 54 + i * 296
        _glass_box(draw, (x0, 158, x0 + 278, 304), outline=col)
        draw.text((x0 + 18, 176), k, font=FONT_KICKER, fill=col)
        draw.text((x0 + 18, 210), v if reveal > 0.25 else "...", font=FONT_H1, fill=C_WHITE)
        draw.text((x0 + 18, 266), sub, font=FONT_SMALL, fill=C_SUB)

    # Bottom Left: 10x10 Injection Recovery Heatmap Animation
    _glass_box(draw, (54, 326, 636, 636), outline=C_EMERALD)
    draw.text((80, 344), "10 × 10 SYNTHETIC INJECTION–RECOVERY GRID", font=FONT_KICKER, fill=C_EMERALD)
    mat = np.array(bm["injection_recovery"]["recovery_matrix"], dtype=float)
    cell_w, cell_h = 46, 22
    n_cells_lit = int(_ease_out(min(1.0, p * 1.3)) * 100)
    idx_cnt = 0
    for r in range(10):
        for c in range(10):
            cx0 = 110 + c * (cell_w + 3)
            cy0 = 380 + r * (cell_h + 2)
            if idx_cnt < n_cells_lit:
                val = mat[9 - r, c]
                col = C_EMERALD if val >= 0.8 else (C_AMBER if val >= 0.4 else (130, 32, 38))
            else:
                col = (24, 34, 52)
            draw.rectangle((cx0, cy0, cx0 + cell_w, cy0 + cell_h), fill=col)
            idx_cnt += 1

    # Bottom Right: Honest Insufficient Evidence Card
    _glass_box(draw, (664, 326, 1226, 636), outline=C_AMBER)
    draw.text((692, 344), "RESPONSIBLE SCIENTIFIC BEHAVIOR", font=FONT_KICKER, fill=C_AMBER)
    draw.text((692, 380), "Why 'Insufficient Evidence' Matters", font=FONT_H2, fill=C_WHITE)
    draw.text((692, 428), "• Single TESS sectors span only ~27 days.", font=FONT_BODY, fill=C_SUB)
    draw.text((692, 464), "• Longer-period planets may cross only once or twice.", font=FONT_BODY, fill=C_SUB)
    draw.text((692, 500), "• Instead of outputting a fake 0/100 score,", font=FONT_BODY, fill=C_SUB)
    draw.text((692, 536), "  KYBER flags INSUFFICIENT EVIDENCE cleanly", font=FONT_BODY, fill=C_AMBER)
    draw.text((692, 572), "  and recommends multi-sector stitching.", font=FONT_BODY, fill=C_SUB)


def draw_scene_7(img: Image.Image, draw: ImageDraw.ImageDraw, t: float, dur: float) -> None:
    """AutoScientist LoRA Narrator + Offline Architecture."""
    p = t / dur
    _header(draw, "07 · AUTOSCIENTIST LORA NARRATOR", "Domain-Calibrated Plain-English Vetting", "PART 7 / 8",
            "AutoScientist expanded 30 seed rows to 750 traces and fine-tuned a 120B PEFT LoRA adapter.")

    # Left: Expansion + Loss Curve
    _glass_box(draw, (54, 158, 660, 636), outline=C_CYAN)
    draw.text((80, 180), "TRAINING CONVERGENCE (24 STEPS · r=4, α=8)", font=FONT_KICKER, fill=C_CYAN)
    draw.text((80, 210), "Base: togethercomputer/gpt-oss-120b-bf16", font=FONT_MONO, fill=C_WHITE)
    draw.text((80, 240), "Dataset Quality: 8.0 → 8.6 (+7.5%) | Win Rate: 0.4211", font=FONT_SMALL, fill=C_EMERALD)

    # Extract eval losses from trainer_state.json
    logs = ASSETS["trainer"]["log_history"]
    train_pts = [(l["step"], l["loss"]) for l in logs if "loss" in l]
    eval_pts = [(l["step"], l["eval_loss"]) for l in logs if "eval_loss" in l]
    gx0, gx1, gy0, gy1 = 100, 620, 290, 560
    draw.line((gx0, gy1, gx1, gy1), fill=C_BORDER, width=2)
    draw.line((gx0, gy0, gx0, gy1), fill=C_BORDER, width=2)

    def _map_pt(step, loss_val):
        x = int(gx0 + (step / 24.0) * (gx1 - gx0))
        y = int(gy1 - ((loss_val - 1.3) / 1.8) * (gy1 - gy0))
        return (x, max(gy0, min(gy1, y)))

    n_tr = max(2, int(_ease_out(min(1.0, p * 1.4)) * len(train_pts)))
    if n_tr >= 2:
        draw.line([_map_pt(s, v) for s, v in train_pts[:n_tr]], fill=(100, 140, 200), width=2)
    n_ev = max(1, int(_ease_out(min(1.0, p * 1.4)) * len(eval_pts)))
    ev_mapped = [_map_pt(s, v) for s, v in eval_pts[:n_ev]]
    if len(ev_mapped) >= 2:
        draw.line(ev_mapped, fill=C_EMERALD, width=4)
    for ex, ey in ev_mapped:
        draw.ellipse((ex - 5, ey - 5, ex + 5, ey + 5), fill=C_WHITE, outline=C_EMERALD, width=2)
    draw.text((112, 578), "Eval Loss: 2.0325 (step 8) → 1.5728 (step 24) · 0 NaN batches", font=FONT_SMALL, fill=C_EMERALD)

    # Right: Cloud Multi-LoRA vs Offline Fallback
    _glass_box(draw, (690, 158, 1226, 636), outline=C_PURPLE)
    draw.text((718, 180), "PRACTICAL LAPTOP DEPLOYMENT", font=FONT_KICKER, fill=C_PURPLE)
    _glass_box(draw, (718, 224, 1198, 396), outline=C_CYAN, fill=(16, 26, 44), radius=14)
    draw.text((738, 242), "Cloud LoRA Endpoint Mode", font=FONT_H3, fill=C_CYAN)
    draw.text((738, 280), "Calls OpenAI-compatible /chat/completions", font=FONT_BODY, fill=C_SUB)
    draw.text((738, 312), "via KYBER_NARRATOR_BASE_URL + Model.", font=FONT_BODY, fill=C_SUB)
    draw.text((738, 344), "Zero 120B local RAM overhead.", font=FONT_SMALL, fill=C_EMERALD)

    _glass_box(draw, (718, 424, 1198, 598), outline=C_AMBER, fill=(22, 24, 34), radius=14)
    draw.text((738, 442), "Offline Physics Fallback Mode", font=FONT_H3, fill=C_AMBER)
    draw.text((738, 480), "Always active when offline or unconfigured.", font=FONT_BODY, fill=C_SUB)
    draw.text((738, 512), "Narrates directly from measured gates + β.", font=FONT_BODY, fill=C_SUB)
    draw.text((738, 544), "100% deterministic · Never overrides physics.", font=FONT_SMALL, fill=C_WHITE)


def draw_scene_8(img: Image.Image, draw: ImageDraw.ImageDraw, t: float, dur: float) -> None:
    """Live 3-Level Web Architecture & Closing Takeaway."""
    p = t / dur
    _header(draw, "08 · LIVE WORKSPACE & TAKEAWAY", "Three-Level Interactive Explorer — Built for Judges", "PART 8 / 8",
            "From a 3D solar system down to every residual, physics gate, and downloadable audit report.")

    levels = [
        ("LEVEL A · HOME (#/)", "3D Orbital Hero + Stat Rail", "Live Search by Name, KOI, TIC, KIC + Case Studies", C_CYAN),
        ("LEVEL B · STAR PAGE (#/star/<slug>)", "Bound 3D System + ICET Table", "4 Archive Plots (6,477 Planets) + Pipeline Graphs", C_EMERALD),
        ("LEVEL C · ANALYSIS (#/.../analysis)", "Vetting Workbench + Stress Lab", "Scoped Triage, SHAP, Grad-CAM, Model Proof & LoRA Narrator", C_PURPLE),
    ]
    n_on = min(3, int(p * 3.8) + 1)
    for i, (t1, t2, t3, col) in enumerate(levels):
        x0 = 54 + i * 398
        active = i < n_on
        _glass_box(draw, (x0, 168, x0 + 376, 404), outline=col if active else C_BORDER, fill=(18, 28, 46) if active else C_PANEL)
        draw.text((x0 + 20, 190), t1, font=FONT_KICKER, fill=col)
        draw.text((x0 + 20, 232), t2, font=FONT_H3, fill=C_WHITE)
        # Wrap short description cleanly
        words = t3.split()
        line1 = " ".join(words[:len(words)//2 + 1])
        line2 = " ".join(words[len(words)//2 + 1:])
        draw.text((x0 + 20, 286), line1, font=FONT_BODY, fill=C_SUB)
        draw.text((x0 + 20, 318), line2, font=FONT_BODY, fill=C_SUB)

    _glass_box(draw, (54, 434, 1226, 636), outline=C_CYAN, fill=(12, 22, 38))
    draw.text((84, 456), "KYBER  ·  DETECT. VET. DISCOVER.", font=FONT_H2, fill=C_CYAN)
    draw.text((84, 506), "Fast automated transit detection + rigorous physics vetting + honest uncertainty + explainable AI.", font=FONT_H3, fill=C_WHITE)
    draw.text((84, 554), "From raw spacecraft brightness to a defensible follow-up decision — completely offline-ready.", font=FONT_BODY, fill=C_SUB)


SCENES = [
    (
        "Act 1: The Exoplanet Transit Challenge",
        draw_scene_1,
        (
            "Welcome to KYBER, an explainable exoplanet signal hunter for NASA Kepler and TESS light curves. "
            "When a distant planet crosses in front of its star, it blocks a tiny fraction of starlight. "
            "For Kepler-10 b, that transit dip is just 176 parts per million — less than two hundredths of a percent — "
            "buried beneath stellar spots, drift, and sudden flares. "
            "KYBER answers three core questions for every star: is there a repeating dip, is it a planet, and can we prove it?"
        ),
    ),
    (
        "Act 2: Uniqueness #1 — Transit-Safe Cleaning",
        draw_scene_2,
        (
            "KYBER's first unique advantage is transit-safe cleaning instead of blind smoothing. "
            "Standard rolling medians bend straight down into the transit dip, erasing small planets before search begins. "
            "KYBER detects preliminary dips, masks those in-transit cadences before fitting a smooth biweight baseline, "
            "and clips only upward 3-sigma flare spikes while keeping downward transits untouched. "
            "On Kepler-10 b, KYBER preserves 184.5 parts per million of core depth, while naive smoothing erodes it to 162.5 ppm."
        ),
    ),
    (
        "Act 3: Complete End-to-End Pipeline Flow",
        draw_scene_3,
        (
            "Let's follow KYBER's eight-stage pipeline from raw photometry to ranked astrophysics verdict. "
            "Stage one ingests Kepler, TESS, or uploaded CSV curves and sets mission cadence automatically. "
            "Stage two runs transit-safe masked cleaning. Stage three runs fast Box Least Squares to shortlist periods, "
            "then hands off to limb-darkened Transit Least Squares for sensitivity. "
            "Stage four fits a physical batman model, and stages five through eight apply five physics gates, hybrid AI scoring, and visual explanations."
        ),
    ),
    (
        "Act 4: Uniqueness #2 — Physics Gets Veto Power",
        draw_scene_4,
        (
            "Dips alone can fool machine learning models. Eclipsing binary stars create convincing planetary impostors. "
            "EB-Impostor-1, KIC 1026032, produces a huge 76,738 parts per million dip every 8.46 days. "
            "In KYBER, physics always holds veto power. Five automated gates check odd-versus-even eclipse depths, "
            "secondary occultation at phase 0.5, Kepler's Third Law duration consistency, flat U-versus-sharp V geometry, and harmonic period aliases. "
            "Any hard physics flag rejects the impostor cleanly."
        ),
    ),
    (
        "Act 5: Explainable Hybrid AI with Zero Leakage",
        draw_scene_5,
        (
            "Once hard physics gates pass, KYBER scores signals by combining a 201-bin 1D Convolutional Neural Network "
            "with an isotonic-calibrated XGBoost model built on nine strictly measured observables, including Pont beta red-noise inflation. "
            "Crucially, zero NASA catalog flags such as koi_fpflag ever enter the model, eliminating answer-key leakage completely. "
            "Astronomers inspect exact SHAP feature drivers and optional Grad-CAM strips showing where the network focused."
        ),
    ),
    (
        "Act 6: Verified Benchmarks & Honest Uncertainty",
        draw_scene_6,
        (
            "Every benchmark is verified under strict star-grouped splits by host KIC ID. "
            "On 1,546 held-out Kepler Objects of Interest, KYBER achieves 0.9319 precision-recall AUC, "
            "85.3 percent precision, and 90.8 percent recall. On synthetic batman injection-recovery across a 10 by 10 grid, "
            "KYBER recovers 98.9 percent of transits at SNR 7.1 or higher, and hits 0.9234 PR-AUC on unseen Kepler stars. "
            "On short 27-day single-sector TESS curves, KYBER avoids guessing and flags Insufficient Evidence."
        ),
    ),
    (
        "Act 7: AutoScientist Fine-Tuned LoRA Narrator",
        draw_scene_7,
        (
            "To translate numerical telemetry into clear science, Adaption Labs AutoScientist expanded 30 leak-free seed vetting rows "
            "into 750 step-by-step reasoning traces, boosting quality from 8.0 to 8.6, and trained a rank-4 PEFT LoRA adapter on gpt-oss-120b. "
            "Across 24 steps, eval loss dropped cleanly from 2.03 to 1.57 with zero NaN batches. "
            "In deployment, FastAPI calls a hosted multi-LoRA endpoint when configured, or falls back deterministically offline with zero 120B laptop RAM usage."
        ),
    ),
    (
        "Act 8: Three-Level Web Explorer & Summary",
        draw_scene_8,
        (
            "Everything comes together inside KYBER's offline-ready, three-level FastAPI and Liquid Glass website. "
            "Home features a real-time Three.js 3D orbital hero, stat rail, catalog search across 40 stars, and case studies. "
            "Clicking any system like Kepler-90 opens its Star Page with an interactive ICET planet table and four NASA Archive population charts. "
            "From there, Analysis unlocks the Vetting Workbench, Stress Lab, Evidence Passport export, and AI Narrator. "
            "KYBER unites fast discovery with transparent, verifiable astrophysics."
        ),
    ),
]


async def _synth_tts(text: str, out_audio: Path) -> None:
    try:
        import edge_tts

        comm = edge_tts.Communicate(text, VOICE, rate="-3%")
        await comm.save(str(out_audio))
    except Exception as exc:
        print(f"edge-tts fallback triggered ({exc}); using Windows offline SpeechSynthesizer")
        wav_tmp = out_audio.with_suffix(".wav")
        escaped = text.replace("'", "''")
        ps = (
            "Add-Type -AssemblyName System.Speech; "
            "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
            "$s.Rate = 0; "
            f"$s.SetOutputToWaveFile('{wav_tmp}'); "
            f"$s.Speak('{escaped}'); "
            "$s.Dispose()"
        )
        subprocess.run(["powershell", "-NoProfile", "-Command", ps], check=True)
        if out_audio.suffix.lower() != ".wav":
            wav_tmp.replace(out_audio)


def _probe_duration(ffmpeg_bin: str, media_path: Path) -> float:
    proc = subprocess.run(
        [ffmpeg_bin, "-i", str(media_path)],
        capture_output=True,
        text=True,
        check=False,
    )
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.\d+)", proc.stderr)
    if not m:
        return 35.0
    h, mn, s = int(m.group(1)), int(m.group(2)), float(m.group(3))
    return h * 3600 + mn * 60 + s


async def _build_all_audio(ffmpeg_bin: str, tmp_dir: Path) -> tuple[list[float], Path]:
    durations: list[float] = []
    mp3_paths: list[Path] = []
    for idx, (_, _, script) in enumerate(SCENES):
        mp3 = tmp_dir / f"seg_{idx:02d}.mp3"
        await _synth_tts(script, mp3)
        dur = _probe_duration(ffmpeg_bin, mp3) + 1.25  # clean breath pause between acts
        durations.append(dur)
        mp3_paths.append(mp3)

    # Pad each mp3 cleanly to exact scene duration and concatenate into full audio track
    wav_parts: list[Path] = []
    for idx, (mp3, target_dur) in enumerate(zip(mp3_paths, durations)):
        wav = tmp_dir / f"seg_{idx:02d}.wav"
        subprocess.run(
            [
                ffmpeg_bin, "-y", "-i", str(mp3),
                "-af", f"apad=whole_dur={target_dur:.3f}",
                "-ar", "44100", "-ac", "2", str(wav),
            ],
            capture_output=True, check=True,
        )
        wav_parts.append(wav)

    concat_txt = tmp_dir / "concat.txt"
    concat_txt.write_text("\n".join(f"file '{p.as_posix()}'" for p in wav_parts), encoding="utf-8")
    full_audio = tmp_dir / "narration_full.wav"
    subprocess.run(
        [ffmpeg_bin, "-y", "-f", "concat", "-safe", "0", "-i", str(concat_txt), "-c", "copy", str(full_audio)],
        capture_output=True, check=True,
    )
    return durations, full_audio


def main() -> None:
    ffmpeg_bin = imageio_ffmpeg.get_ffmpeg_exe()
    with tempfile.TemporaryDirectory() as td:
        tmp_dir = Path(td)
        print("Synthesizing 8 neural voiceover narration tracks...")
        durations, full_audio = asyncio.run(_build_all_audio(ffmpeg_bin, tmp_dir))
        total_dur = sum(durations)
        print(f"Scene durations (s): {[round(d, 1) for d in durations]} | Total = {total_dur:.1f}s ({total_dur/60:.2f} min)")

        # Stream raw RGB24 frames directly to ffmpeg and mux audio cleanly
        cmd = [
            ffmpeg_bin, "-y",
            "-f", "rawvideo", "-vcodec", "rawvideo",
            "-s", f"{W}x{H}", "-pix_fmt", "rgb24", "-r", str(FPS),
            "-i", "pipe:0",
            "-i", str(full_audio),
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "160k",
            "-shortest",
            str(OUT_VIDEO),
        ]
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
        assert proc.stdin is not None

        elapsed_global = 0.0
        for scene_idx, ((act_lbl, draw_fn, _), dur) in enumerate(zip(SCENES, durations)):
            n_frames = max(1, int(round(dur * FPS)))
            print(f"Rendering Scene {scene_idx + 1}/8 ({act_lbl}, {n_frames} frames)...", flush=True)
            for fi in range(n_frames):
                t_local = fi / FPS
                frame = BASE_BG.copy()
                draw = ImageDraw.Draw(frame)
                draw_fn(frame, draw, t_local, dur)
                g_frac = (elapsed_global + t_local) / max(total_dur, 1.0)
                _footer_progress(draw, g_frac, act_lbl, total_dur)
                proc.stdin.write(frame.tobytes())
            elapsed_global += dur

        proc.stdin.close()
        stderr_out = proc.stderr.read().decode(errors="replace") if proc.stderr else ""
        rc = proc.wait()
        if rc != 0:
            raise RuntimeError(f"ffmpeg failed ({rc}):\n{stderr_out[-1200:]}")

    final_dur = _probe_duration(ffmpeg_bin, OUT_VIDEO)
    size_mb = OUT_VIDEO.stat().st_size / (1024 * 1024)
    print(f"DONE: {OUT_VIDEO} ({size_mb:.2f} MB, duration {final_dur:.1f}s = {final_dur/60:.2f} min)")


if __name__ == "__main__":
    main()
