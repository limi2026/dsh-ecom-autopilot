#!/usr/bin/env python3
"""
Local pixel-exact Xiaohongshu / Xingtu style cover text compositor (0 credits, 0 pixel hallucination).
Preserves 100% of original image pixels untouched while rendering crisp rounded Chinese headline + pill subline.
Reads JSON config from stdin (or CLI path) and prints __EAP_RESULT__ JSON line on stdout.
"""
import glob
import json
import math
import os
import sys
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageStat


def find_font_file(candidates):
    for pattern in candidates:
        if os.path.isfile(pattern):
            return pattern
        matches = glob.glob(pattern, recursive=True)
        for m in matches:
            if os.path.isfile(m):
                return m
    return None


HEADLINE_FONT_CANDIDATES = [
    "/System/Library/AssetsV2/**/WawaSC-Regular.otf",
    "/System/Library/AssetsV2/**/Yuanti.ttc",
    "/System/Library/AssetsV2/**/Hannotate.ttc",
    "/System/Library/AssetsV2/**/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
]

SUBLINE_FONT_CANDIDATES = [
    "/System/Library/AssetsV2/**/Hannotate.ttc",
    "/System/Library/AssetsV2/**/Yuanti.ttc",
    "/System/Library/AssetsV2/**/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
]

DOUYIN_SANS_CANDIDATES = [
    "/System/Library/AssetsV2/**/PingFang.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/AssetsV2/**/Yuanti.ttc",
]


def font_covers_text(font, text):
    for ch in (text or ""):
        if ch.isspace():
            continue
        try:
            mask = font.getmask(ch)
            if mask.getbbox() is None:
                return False
        except Exception:
            return False
    return True


def load_font(candidates, size, sample_text="", prefer_bold=False):
    fallback_font = None
    fallback_path = ""
    for pattern in candidates:
        paths = [pattern] if os.path.isfile(pattern) else sorted(glob.glob(pattern, recursive=True))
        for path in paths:
            if not os.path.isfile(path):
                continue
            max_idx = 14 if path.lower().endswith(".ttc") else 1
            faces = []
            for idx in range(max_idx):
                try:
                    f = ImageFont.truetype(path, size=size, index=idx)
                    fam, style = f.getname()
                    fam_u = (fam or "").upper()
                    style_u = (style or "").upper()
                    # Reject TC/HK/MO variants when SC exists
                    if any(tag in fam_u for tag in (" TC", " HK", " MO")):
                        continue
                    score = 0
                    if " SC" in fam_u or fam_u.endswith("SC"):
                        score += 20
                    if prefer_bold and any(w in style_u for w in ("BOLD", "SEMIBOLD", "HEAVY", "MEDIUM")):
                        score += 10
                    elif not prefer_bold and any(w in style_u for w in ("MEDIUM", "REGULAR", "BOLD")):
                        score += 8
                    faces.append((score, f, path))
                except Exception:
                    break
            faces.sort(key=lambda x: x[0], reverse=True)
            for _, f, fp in faces:
                if fallback_font is None:
                    fallback_font, fallback_path = f, fp
                if not sample_text or font_covers_text(f, sample_text):
                    return f, fp
    if fallback_font is not None:
        return fallback_font, fallback_path
    return ImageFont.load_default(), ""


def analyze_top_region(img):
    """Determine if top edge is a solid UI/screenshot header and whether top 22% is visually busy."""
    rgb = img.convert("RGB")
    w, h = rgb.size

    # Top edge color stats (top 1.5% strip)
    edge_h = max(4, int(h * 0.015))
    edge_crop = rgb.crop((0, 0, w, edge_h))
    edge_stat = ImageStat.Stat(edge_crop)
    edge_mean = tuple(int(round(c)) for c in edge_stat.mean[:3])
    edge_std = sum(edge_stat.stddev[:3]) / 3.0
    is_solid_top = edge_std < 18.0
    is_light_top = (edge_mean[0] * 0.299 + edge_mean[1] * 0.587 + edge_mean[2] * 0.114) > 215

    # Top 22% busyness (edge energy via FIND_EDGES)
    top_h = max(24, int(h * 0.22))
    top_gray = rgb.crop((0, 0, w, top_h)).convert("L")
    edges = top_gray.filter(ImageFilter.FIND_EDGES)
    edge_energy = ImageStat.Stat(edges).mean[0]

    # High-contrast crisp text/UI detection: bright background + sharp dark pixels in top 22%
    hist = top_gray.histogram()
    total_px = max(1, w * top_h)
    very_bright_ratio = sum(hist[235:]) / total_px
    dark_ink_ratio = sum(hist[:110]) / total_px
    is_ui_screenshot = is_solid_top and is_light_top and (very_bright_ratio > 0.55) and (dark_ink_ratio > 0.012 or edge_energy > 6.0)

    return {
        "edge_mean": edge_mean,
        "edge_std": edge_std,
        "is_solid_top": is_solid_top,
        "is_light_top": is_light_top,
        "edge_energy": edge_energy,
        "is_ui_screenshot": is_ui_screenshot,
    }


def draw_sparkle(draw, cx, cy, r, stroke_w):
    """Draw a cute 4-point Xingtu sparkle star with charcoal outline + white fill."""
    pts = []
    for i in range(8):
        ang = i * math.pi / 4.0
        rad = r if i % 2 == 0 else r * 0.30
        pts.append((cx + rad * math.cos(ang), cy + rad * math.sin(ang)))
    # Outer dark charcoal stroke by drawing slightly expanded polygon
    outer_pts = []
    for i in range(8):
        ang = i * math.pi / 4.0
        rad = (r + stroke_w) if i % 2 == 0 else (r * 0.30 + stroke_w * 0.8)
        outer_pts.append((cx + rad * math.cos(ang), cy + rad * math.sin(ang)))
    draw.polygon(outer_pts, fill=(32, 32, 38, 255))
    draw.polygon(pts, fill=(255, 255, 255, 255))


def render_xingtu_badge_layer(canvas_w, headline, subline, is_light_bg):
    """Render supersampled 2x RGBA transparent overlay containing headline + subline pill."""
    scale = 2
    sw = canvas_w * scale
    h_text = (headline or "").strip()
    s_text = (subline or "").strip()
    if not h_text and s_text:
        h_text, s_text = s_text, ""
    if not h_text:
        return Image.new("RGBA", (canvas_w, 1), (0, 0, 0, 0))

    # Compute headline font size: ~10.5% of canvas width, shrink gracefully if text is long
    max_text_w = int(sw * 0.84)
    base_size = max(28 * scale, int(sw * 0.112))
    font_size = base_size
    h_font = None
    while font_size >= 18 * scale:
        f, _ = load_font(HEADLINE_FONT_CANDIDATES, font_size, sample_text=h_text, prefer_bold=True)
        bbox = f.getbbox(h_text)
        tw = bbox[2] - bbox[0]
        if tw <= max_text_w:
            h_font = f
            break
        font_size = int(font_size * 0.92)
    if h_font is None:
        h_font, _ = load_font(HEADLINE_FONT_CANDIDATES, 18 * scale, sample_text=h_text, prefer_bold=True)

    # Outer charcoal stroke + subtle inner white boldening for plump Xingtu look
    outer_stroke = max(3 * scale, int(round(font_size * 0.085)))
    inner_bold = max(1, int(round(font_size * 0.018)))

    h_bbox = h_font.getbbox(h_text, stroke_width=outer_stroke)
    h_w = h_bbox[2] - h_bbox[0]
    h_h = h_bbox[3] - h_bbox[1]

    # Measure subline
    s_font = None
    s_w = 0
    s_h = 0
    pill_pad_x = 0
    pill_pad_y = 0
    if s_text:
        s_size = max(14 * scale, int(round(font_size * 0.44)))
        max_sub_w = int(sw * 0.80)
        while s_size >= 12 * scale:
            sf, _ = load_font(SUBLINE_FONT_CANDIDATES, s_size, sample_text=s_text, prefer_bold=True)
            sb = sf.getbbox(s_text)
            if (sb[2] - sb[0]) <= max_sub_w:
                s_font = sf
                break
            s_size = int(s_size * 0.92)
        if s_font is None:
            s_font, _ = load_font(SUBLINE_FONT_CANDIDATES, 12 * scale, sample_text=s_text, prefer_bold=True)
        sb = s_font.getbbox(s_text)
        s_w = sb[2] - sb[0]
        s_h = sb[3] - sb[1]
        pill_pad_x = max(12 * scale, int(round(s_size * 0.58)))
        pill_pad_y = max(6 * scale, int(round(s_size * 0.30)))

    gap_y = max(10 * scale, int(round(font_size * 0.22))) if s_text else 0
    margin_top = max(16 * scale, int(round(font_size * 0.28)))
    margin_bot = max(14 * scale, int(round(font_size * 0.24)))
    pill_h = (s_h + pill_pad_y * 2) if s_text else 0
    pill_w = (s_w + pill_pad_x * 2) if s_text else 0

    layer_h = margin_top + h_h + gap_y + pill_h + margin_bot + int(font_size * 0.35)
    pad_x = max(24 * scale, int(sw * 0.065))

    # Draw headline on its own sub-layer so we can gently tilt (-2.0 deg) without tilting the subline pill
    hl_canvas_w = sw
    hl_canvas_h = h_h + int(font_size * 0.70)
    hl_shadow = Image.new("RGBA", (hl_canvas_w, hl_canvas_h), (0, 0, 0, 0))
    hl_main = Image.new("RGBA", (hl_canvas_w, hl_canvas_h), (0, 0, 0, 0))

    hl_x = pad_x
    hl_y = int(font_size * 0.30) - h_bbox[1]

    # Soft shadow behind headline
    sh_draw = ImageDraw.Draw(hl_shadow)
    shadow_alpha = 52 if is_light_bg else 115
    sh_draw.text(
        (hl_x + 3 * scale, hl_y + 5 * scale),
        h_text,
        font=h_font,
        fill=(24, 24, 27, shadow_alpha),
        stroke_width=outer_stroke,
        stroke_fill=(24, 24, 27, shadow_alpha),
    )
    hl_shadow = hl_shadow.filter(ImageFilter.GaussianBlur(radius=4 * scale))

    # Crisp milky-white fill + charcoal outline
    m_draw = ImageDraw.Draw(hl_main)
    m_draw.text(
        (hl_x, hl_y),
        h_text,
        font=h_font,
        fill=(255, 255, 255, 255),
        stroke_width=outer_stroke,
        stroke_fill=(34, 34, 40, 255),
    )
    # Second pass inner crisp milky white fill for plump strokes
    m_draw.text(
        (hl_x, hl_y),
        h_text,
        font=h_font,
        fill=(255, 255, 255, 255),
        stroke_width=inner_bold,
        stroke_fill=(255, 255, 255, 255),
    )

    # Subtle hand-drawn Xingtu sparkles near top-left & bottom-right of headline
    sp_r = max(8 * scale, int(font_size * 0.17))
    sp_stroke = max(2 * scale, int(outer_stroke * 0.45))
    left_sp_x = max(sp_r + 6 * scale, hl_x - int(sp_r * 0.6))
    left_sp_y = max(sp_r + 4 * scale, int(font_size * 0.34))
    draw_sparkle(m_draw, left_sp_x, left_sp_y, sp_r, sp_stroke)
    right_sp_x = min(sw - sp_r - 8 * scale, hl_x + h_w + int(sp_r * 0.65))
    right_sp_y = min(hl_canvas_h - sp_r - 4 * scale, int(font_size * 0.30) + h_h - int(sp_r * 0.2))
    draw_sparkle(m_draw, right_sp_x, right_sp_y, int(sp_r * 0.85), sp_stroke)

    # Combine shadow + main and rotate gently (-1.8 deg)
    hl_combined = Image.alpha_composite(hl_shadow, hl_main)
    hl_rotated = hl_combined.rotate(1.8, resample=Image.Resampling.BICUBIC, expand=False, center=(hl_x + h_w // 2, hl_canvas_h // 2))

    # Compose final overlay layer
    overlay = Image.new("RGBA", (sw, layer_h), (0, 0, 0, 0))
    overlay.alpha_composite(hl_rotated, (0, max(0, margin_top - int(font_size * 0.16))))

    # Draw subline rounded note pill right below headline (left-aligned)
    if s_text and s_font is not None:
        pill_x = pad_x + int(font_size * 0.04)
        pill_y = margin_top + h_h + gap_y + int(font_size * 0.14)
        radius = max(8 * scale, int(pill_h * 0.30))

        # Subtle pill drop shadow
        p_shadow = Image.new("RGBA", (sw, layer_h), (0, 0, 0, 0))
        ps_draw = ImageDraw.Draw(p_shadow)
        ps_draw.rounded_rectangle(
            [pill_x + 2 * scale, pill_y + 4 * scale, pill_x + pill_w + 2 * scale, pill_y + pill_h + 4 * scale],
            radius=radius,
            fill=(0, 0, 0, 26 if is_light_bg else 58),
        )
        p_shadow = p_shadow.filter(ImageFilter.GaussianBlur(radius=4 * scale))
        overlay = Image.alpha_composite(overlay, p_shadow)

        p_draw = ImageDraw.Draw(overlay)
        pill_fill = (244, 244, 246, 246) if is_light_bg else (255, 255, 255, 236)
        pill_outline = (224, 224, 228, 255) if is_light_bg else (255, 255, 255, 255)
        p_draw.rounded_rectangle(
            [pill_x, pill_y, pill_x + pill_w, pill_y + pill_h],
            radius=radius,
            fill=pill_fill,
            outline=pill_outline,
            width=max(1, scale),
        )
        sb = s_font.getbbox(s_text)
        tx = pill_x + pill_pad_x - sb[0]
        ty = pill_y + pill_pad_y - sb[1]
        p_draw.text((tx, ty), s_text, font=s_font, fill=(30, 30, 36, 255))

    # Downsample 2x -> 1x with Lanczos for ultra-crisp edges
    final_h = max(1, int(round(layer_h / scale)))
    return overlay.resize((canvas_w, final_h), Image.Resampling.LANCZOS)


def render_douyin_punch_layer(canvas_w, headline, subline):
    """Render Douyin-native centered crisp bold white text with clean black outline (e.g. '貌美原皮' / '这是什么东西啊！')."""
    scale = 2
    sw = canvas_w * scale
    lines = [t.strip() for t in (headline, subline) if (t or "").strip()]
    if not lines:
        return Image.new("RGBA", (canvas_w, 1), (0, 0, 0, 0))

    max_text_w = int(sw * 0.86)
    longest = max(lines, key=len)
    font_size = max(24 * scale, int(sw * 0.088))
    font = None
    while font_size >= 16 * scale:
        f, _ = load_font(DOUYIN_SANS_CANDIDATES, font_size, sample_text="".join(lines), prefer_bold=True)
        bb = f.getbbox(longest)
        if (bb[2] - bb[0]) <= max_text_w:
            font = f
            break
        font_size = int(font_size * 0.92)
    if font is None:
        font, _ = load_font(DOUYIN_SANS_CANDIDATES, 16 * scale, sample_text="".join(lines), prefer_bold=True)

    stroke_w = max(3 * scale, int(round(font_size * 0.105)))
    line_gap = max(8 * scale, int(round(font_size * 0.24)))
    metrics = []
    total_h = 0
    for idx, ln in enumerate(lines):
        bb = font.getbbox(ln, stroke_width=stroke_w)
        lw = bb[2] - bb[0]
        lh = bb[3] - bb[1]
        metrics.append((ln, bb, lw, lh))
        total_h += lh + (line_gap if idx > 0 else 0)

    pad_y = max(14 * scale, int(round(font_size * 0.35)))
    layer_h = total_h + pad_y * 2
    shadow = Image.new("RGBA", (sw, layer_h), (0, 0, 0, 0))
    main = Image.new("RGBA", (sw, layer_h), (0, 0, 0, 0))
    sh_draw = ImageDraw.Draw(shadow)
    m_draw = ImageDraw.Draw(main)

    cur_y = pad_y
    for ln, bb, lw, lh in metrics:
        tx = (sw - lw) // 2 - bb[0]
        ty = cur_y - bb[1]
        sh_draw.text(
            (tx, ty + 3 * scale),
            ln,
            font=font,
            fill=(0, 0, 0, 128),
            stroke_width=stroke_w,
            stroke_fill=(0, 0, 0, 128),
        )
        m_draw.text(
            (tx, ty),
            ln,
            font=font,
            fill=(255, 255, 255, 255),
            stroke_width=stroke_w,
            stroke_fill=(18, 18, 22, 255),
        )
        cur_y += lh + line_gap

    shadow = shadow.filter(ImageFilter.GaussianBlur(radius=3 * scale))
    combined = Image.alpha_composite(shadow, main)
    final_h = max(1, int(round(layer_h / scale)))
    return combined.resize((canvas_w, final_h), Image.Resampling.LANCZOS)


def render_douyin_pill_layer(canvas_w, headline, subline):
    """Render Douyin-native red rounded sticker bar with bold white text (e.g. '11岁生日礼物')."""
    scale = 2
    sw = canvas_w * scale
    text = " ".join([t.strip() for t in (headline, subline) if (t or "").strip()]).strip()
    if not text:
        return Image.new("RGBA", (canvas_w, 1), (0, 0, 0, 0))

    max_text_w = int(sw * 0.78)
    font_size = max(20 * scale, int(sw * 0.064))
    font = None
    while font_size >= 15 * scale:
        f, _ = load_font(DOUYIN_SANS_CANDIDATES, font_size, sample_text=text, prefer_bold=True)
        bb = f.getbbox(text)
        if (bb[2] - bb[0]) <= max_text_w:
            font = f
            break
        font_size = int(font_size * 0.92)
    if font is None:
        font, _ = load_font(DOUYIN_SANS_CANDIDATES, 15 * scale, sample_text=text, prefer_bold=True)

    bb = font.getbbox(text)
    tw = bb[2] - bb[0]
    th = bb[3] - bb[1]
    pad_x = max(18 * scale, int(round(font_size * 0.50)))
    pad_y = max(10 * scale, int(round(font_size * 0.30)))
    pill_w = tw + pad_x * 2
    pill_h = th + pad_y * 2
    margin = max(14 * scale, int(round(font_size * 0.35)))
    layer_h = pill_h + margin * 2

    px = (sw - pill_w) // 2
    py = margin
    radius = max(8 * scale, int(round(pill_h * 0.18)))

    shadow = Image.new("RGBA", (sw, layer_h), (0, 0, 0, 0))
    sh_draw = ImageDraw.Draw(shadow)
    sh_draw.rounded_rectangle(
        [px, py + 4 * scale, px + pill_w, py + pill_h + 4 * scale],
        radius=radius,
        fill=(0, 0, 0, 72),
    )
    shadow = shadow.filter(ImageFilter.GaussianBlur(radius=4 * scale))

    main = Image.new("RGBA", (sw, layer_h), (0, 0, 0, 0))
    m_draw = ImageDraw.Draw(main)
    m_draw.rounded_rectangle(
        [px, py, px + pill_w, py + pill_h],
        radius=radius,
        fill=(242, 34, 62, 245),
    )
    tx = px + pad_x - bb[0]
    ty = py + pad_y - bb[1]
    m_draw.text((tx, ty), text, font=font, fill=(255, 255, 255, 255))

    combined = Image.alpha_composite(shadow, main)
    final_h = max(1, int(round(layer_h / scale)))
    return combined.resize((canvas_w, final_h), Image.Resampling.LANCZOS)


TIER_META = [
    ("夯", (232, 46, 56, 255), (255, 255, 255, 255)),
    ("顶级", (245, 130, 32, 255), (255, 255, 255, 255)),
    ("人上人", (248, 200, 48, 255), (24, 24, 27, 255)),
    ("NPC", (100, 116, 139, 255), (255, 255, 255, 255)),
    ("拉完了", (63, 63, 70, 255), (212, 212, 216, 255)),
]


def crop_center_square(img, size):
    w, h = img.size
    side = min(w, h)
    left = (w - side) // 2
    top = (h - side) // 2
    sq = img.crop((left, top, left + side, top + side))
    return sq.resize((size, size), Image.Resampling.LANCZOS)


def make_rounded_thumb(img, size, radius):
    sq = crop_center_square(img, size).convert("RGBA")
    mask = Image.new("L", (size, size), 0)
    md = ImageDraw.Draw(mask)
    md.rounded_rectangle([0, 0, size, size], radius=radius, fill=255)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(sq, (0, 0), mask)
    return out


def render_tier_list_cover(orig_img, headline, subline, tier_rows=None, pain_image_path=""):
    """Render an authentic 3:4 Douyin '从夯到拉' 5-tier ranking chart cover (1080x1440, 0 credits)."""
    W, H = 1080, 1440
    canvas = Image.new("RGBA", (W, H), (17, 17, 21, 255))
    draw = ImageDraw.Draw(canvas)

    # Subtle top warm radial glow accent
    glow = Image.new("RGBA", (W, 340), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([W // 2 - 420, -180, W // 2 + 420, 220], fill=(232, 46, 56, 36))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=60))
    canvas.alpha_composite(glow, (0, 0))
    draw = ImageDraw.Draw(canvas)

    title_txt = (headline or "透明手机壳从夯到拉").strip()
    sub_txt = (subline or "实拍锐评 · 不服评论区来辩").strip()

    # Header title
    t_size = 76
    t_font = None
    while t_size >= 40:
        f, _ = load_font(DOUYIN_SANS_CANDIDATES, t_size, sample_text=title_txt, prefer_bold=True)
        bb = f.getbbox(title_txt)
        if (bb[2] - bb[0]) <= W - 96:
            t_font = f
            break
        t_size = int(t_size * 0.92)
    if t_font is None:
        t_font, _ = load_font(DOUYIN_SANS_CANDIDATES, 40, sample_text=title_txt, prefer_bold=True)
    t_bb = t_font.getbbox(title_txt)
    tw = t_bb[2] - t_bb[0]
    th = t_bb[3] - t_bb[1]
    tx = (W - tw) // 2 - t_bb[0]
    ty = 64 - t_bb[1]
    draw.text((tx, ty), title_txt, font=t_font, fill=(255, 255, 255, 255))

    # Subtitle pill
    s_font, _ = load_font(DOUYIN_SANS_CANDIDATES, 32, sample_text=sub_txt, prefer_bold=False)
    s_bb = s_font.getbbox(sub_txt)
    sw = s_bb[2] - s_bb[0]
    sh = s_bb[3] - s_bb[1]
    pill_w = min(W - 120, sw + 48)
    pill_h = sh + 22
    px = (W - pill_w) // 2
    py = 64 + th + 26
    draw.rounded_rectangle([px, py, px + pill_w, py + pill_h], radius=pill_h // 2, fill=(39, 39, 46, 255), outline=(63, 63, 74, 255), width=2)
    draw.text(((W - sw) // 2 - s_bb[0], py + (pill_h - sh) // 2 - s_bb[1]), sub_txt, font=s_font, fill=(228, 228, 234, 255))

    # Normalize 5 tier rows
    default_rows = [
        {"rank": "夯", "label": "高透全包软边壳", "sub": "透出原机酒红还不刮框", "highlight": True},
        {"rank": "顶级", "label": "原厂硅胶/织物壳", "sub": "手感稳但价格偏贵"},
        {"rank": "人上人", "label": "潮流大牌印花壳", "sub": "好看但偏厚溢价高"},
        {"rank": "NPC", "label": "发雾磨砂半透壳", "sub": "遮原机色容易显灰脏"},
        {"rank": "拉完了", "label": "9.9 发黄硬塑料壳", "sub": "难拆装还容易刮花中框"},
    ]
    rows = []
    raw_in = tier_rows if isinstance(tier_rows, list) and len(tier_rows) >= 3 else default_rows
    for idx in range(5):
        src_r = raw_in[idx] if idx < len(raw_in) and isinstance(raw_in[idx], dict) else default_rows[idx]
        rank_name, bg_col, fg_col = TIER_META[idx]
        rows.append({
            "rank": str(src_r.get("rank") or rank_name).strip() or rank_name,
            "label": str(src_r.get("label") or default_rows[idx]["label"]).strip()[:18],
            "sub": str(src_r.get("sub") or default_rows[idx]["sub"]).strip()[:22],
            "highlight": bool(src_r.get("highlight") or idx == 0),
            "bg": bg_col,
            "fg": fg_col,
        })

    # Optional pain thumbnail for bottom row
    pain_img = None
    if pain_image_path and os.path.isfile(pain_image_path):
        try:
            pain_img = Image.open(pain_image_path).convert("RGBA")
        except Exception:
            pain_img = None

    # Layout 5 rows cleanly inside [top_y, bottom_y]
    top_y = py + pill_h + 44
    margin_x = 46
    row_gap = 18
    hero_h = 286
    other_h = 176
    badge_w = 188
    cur_y = top_y

    for idx, r in enumerate(rows):
        rh = hero_h if idx == 0 else other_h
        card_x1 = margin_x
        card_x2 = W - margin_x
        card_y1 = cur_y
        card_y2 = cur_y + rh

        # Card background (highlight hero row with subtle warm crimson border)
        card_fill = (32, 24, 28, 255) if idx == 0 else (28, 28, 34, 255)
        card_outline = (232, 46, 56, 210) if idx == 0 else (50, 50, 58, 255)
        draw.rounded_rectangle([card_x1, card_y1, card_x2, card_y2], radius=22, fill=card_fill, outline=card_outline, width=3 if idx == 0 else 2)

        # Left rank badge block
        draw.rounded_rectangle([card_x1 + 10, card_y1 + 10, card_x1 + badge_w, card_y2 - 10], radius=16, fill=r["bg"])
        r_size = 66 if len(r["rank"]) == 1 else (52 if len(r["rank"]) == 2 else 42)
        r_font, _ = load_font(DOUYIN_SANS_CANDIDATES, r_size, sample_text=r["rank"], prefer_bold=True)
        r_bb = r_font.getbbox(r["rank"])
        rw = r_bb[2] - r_bb[0]
        rh_txt = r_bb[3] - r_bb[1]
        rx = card_x1 + 10 + (badge_w - 10 - rw) // 2 - r_bb[0]
        ry = card_y1 + (rh - rh_txt) // 2 - r_bb[1]
        draw.text((rx, ry), r["rank"], font=r_font, fill=r["fg"])

        # Right content area: thumbnail (on hero row 0, and optionally pain row 4) + crisp text
        content_left = card_x1 + badge_w + 26
        content_right = card_x2 - 24

        thumb_img = None
        if idx == 0 and orig_img is not None:
            thumb_size = rh - 36
            thumb_img = make_rounded_thumb(orig_img, thumb_size, radius=18)
            tx_pos = content_right - thumb_size
            ty_pos = card_y1 + 18
            canvas.alpha_composite(thumb_img, (tx_pos, ty_pos))
            draw = ImageDraw.Draw(canvas)
            draw.rounded_rectangle([tx_pos, ty_pos, tx_pos + thumb_size, ty_pos + thumb_size], radius=18, outline=(255, 255, 255, 65), width=2)
            content_right = tx_pos - 22
        elif idx == 4 and pain_img is not None:
            thumb_size = rh - 32
            thumb_img = make_rounded_thumb(pain_img, thumb_size, radius=14)
            tx_pos = content_right - thumb_size
            ty_pos = card_y1 + 16
            canvas.alpha_composite(thumb_img, (tx_pos, ty_pos))
            draw = ImageDraw.Draw(canvas)
            content_right = tx_pos - 20

        avail_w = max(160, content_right - content_left)
        # Main label
        l_size = 50 if idx == 0 else 42
        l_font = None
        while l_size >= 26:
            f, _ = load_font(DOUYIN_SANS_CANDIDATES, l_size, sample_text=r["label"], prefer_bold=True)
            bb = f.getbbox(r["label"])
            if (bb[2] - bb[0]) <= avail_w:
                l_font = f
                break
            l_size = int(l_size * 0.92)
        if l_font is None:
            l_font, _ = load_font(DOUYIN_SANS_CANDIDATES, 26, sample_text=r["label"], prefer_bold=True)
        l_bb = l_font.getbbox(r["label"])
        lh = l_bb[3] - l_bb[1]

        # Sub verdict
        sub_label = r["sub"]
        v_font = None
        vh = 0
        if sub_label:
            v_size = 32 if idx == 0 else 28
            while v_size >= 20:
                f, _ = load_font(DOUYIN_SANS_CANDIDATES, v_size, sample_text=sub_label, prefer_bold=False)
                bb = f.getbbox(sub_label)
                if (bb[2] - bb[0]) <= avail_w:
                    v_font = f
                    break
                v_size = int(v_size * 0.92)
            if v_font is None:
                v_font, _ = load_font(DOUYIN_SANS_CANDIDATES, 20, sample_text=sub_label, prefer_bold=False)
            v_bb = v_font.getbbox(sub_label)
            vh = v_bb[3] - v_bb[1]

        gap_lv = 18 if sub_label else 0
        block_h = lh + gap_lv + vh
        start_y = card_y1 + (rh - block_h) // 2
        draw.text((content_left - l_bb[0], start_y - l_bb[1]), r["label"], font=l_font, fill=(255, 255, 255, 255))
        if sub_label and v_font is not None:
            v_bb = v_font.getbbox(sub_label)
            sub_color = (252, 165, 165, 255) if idx == 0 else (161, 161, 170, 255)
            draw.text((content_left - v_bb[0], start_y + lh + gap_lv - v_bb[1]), sub_label, font=v_font, fill=sub_color)

        cur_y += rh + row_gap

    # Quiet swipe-right footer hint
    foot_txt = "← 往后划看真机实拍与避雷细节"
    f_font, _ = load_font(DOUYIN_SANS_CANDIDATES, 26, sample_text=foot_txt, prefer_bold=False)
    f_bb = f_font.getbbox(foot_txt)
    fw = f_bb[2] - f_bb[0]
    fh = f_bb[3] - f_bb[1]
    foot_y = min(H - fh - 26, cur_y + 10)
    draw.text(((W - fw) // 2 - f_bb[0], foot_y - f_bb[1]), foot_txt, font=f_font, fill=(130, 130, 142, 255))
    return canvas


def parse_aspect_ratio(ar_str):
    s = str(ar_str or "").strip()
    if s == "3:4":
        return 3.0 / 4.0
    if s == "9:16":
        return 9.0 / 16.0
    if s == "1:1":
        return 1.0
    return None


def _wrap_cn_lines(text, font, max_w, max_lines=3):
    """Wrap Chinese/mixed copy cleanly on natural punctuation or width bounds."""
    raw = str(text or "").strip()
    if not raw:
        return []
    # Respect explicit newlines first
    segments = [s.strip() for s in raw.replace("\r", "").split("\n") if s.strip()]
    lines = []
    for seg in segments:
        # Try fitting the whole segment first
        bb = font.getbbox(seg)
        if (bb[2] - bb[0]) <= max_w:
            lines.append(seg)
            continue
        # Otherwise wrap greedily, preferring breaks after punctuation
        cur = ""
        for ch in seg:
            test = cur + ch
            tbb = font.getbbox(test)
            # Never break right before closing/trailing punctuation (avoid orphan leading comma/period!)
            if (tbb[2] - tbb[0]) <= max_w or not cur or ch in "，。！？、；：,.!?;:":
                cur = test
            else:
                # Check if there is a punctuation break inside cur
                cut_idx = -1
                for p_i in range(len(cur) - 1, max(0, len(cur) - 5), -1):
                    if cur[p_i] in "，。！？、；： ":
                        cut_idx = p_i + 1
                        break
                if cut_idx > 1:
                    lines.append(cur[:cut_idx].strip())
                    cur = (cur[cut_idx:] + ch).strip()
                else:
                    lines.append(cur.strip())
                    cur = ch
        if cur.strip():
            lines.append(cur.strip())
    if len(lines) <= max_lines:
        return lines
    kept = lines[:max_lines]
    # Trim trailing line if overly long
    last = kept[-1]
    while len(last) > 2:
        bb = font.getbbox(last)
        if (bb[2] - bb[0]) <= max_w:
            break
        last = last[:-1]
    kept[-1] = last
    return kept


def _analyze_scrapbook_regions(img):
    """Analyze 6 layout zones for cleanliness (low edge energy) + luminance + subject focal center."""
    rgb = img.convert("RGB")
    w, h = rgb.size
    small_w = 180
    small_h = max(120, int(round(h * small_w / float(max(1, w)))))
    sm_gray = rgb.resize((small_w, small_h), Image.Resampling.BILINEAR).convert("L")
    edges = sm_gray.filter(ImageFilter.FIND_EDGES)

    zones_norm = {
        "top_left": (0.04, 0.04, 0.48, 0.30),
        "top_right": (0.50, 0.04, 0.96, 0.30),
        "mid_left": (0.03, 0.30, 0.40, 0.66),
        "mid_right": (0.58, 0.28, 0.97, 0.66),
        "bot_left": (0.04, 0.68, 0.52, 0.95),
        "bot_right": (0.48, 0.68, 0.96, 0.95),
    }
    stats = {}
    for name, (x0, y0, x1, y1) in zones_norm.items():
        box = (int(x0 * small_w), int(y0 * small_h), max(int(x0 * small_w) + 2, int(x1 * small_w)), max(int(y0 * small_h) + 2, int(y1 * small_h)))
        e_mean = ImageStat.Stat(edges.crop(box)).mean[0]
        l_mean = ImageStat.Stat(sm_gray.crop(box)).mean[0]
        l_std = ImageStat.Stat(sm_gray.crop(box)).stddev[0]
        stats[name] = {"edge": e_mean, "luma": l_mean, "std": l_std, "score": e_mean + l_std * 0.22}

    # Estimate focal subject center from edge energy inside the central 70% box
    epx = edges.load()
    sum_w = 0.0
    sum_x = 0.0
    sum_y = 0.0
    cx0, cx1 = int(small_w * 0.16), int(small_w * 0.84)
    cy0, cy1 = int(small_h * 0.18), int(small_h * 0.86)
    for yy in range(cy0, cy1, 2):
        for xx in range(cx0, cx1, 2):
            v = epx[xx, yy]
            if v > 22:
                wt = float(v * v)
                sum_w += wt
                sum_x += xx * wt
                sum_y += yy * wt
    if sum_w > 1.0:
        subj_x = min(0.72, max(0.28, (sum_x / sum_w) / float(small_w)))
        subj_y = min(0.72, max(0.32, (sum_y / sum_w) / float(small_h)))
    else:
        subj_x, subj_y = 0.50, 0.54
    return {"zones": stats, "subject": (subj_x, subj_y)}


def _draw_round_polyline(draw, pts, color, width):
    if len(pts) < 2:
        return
    draw.line(pts, fill=color, width=width, joint="curve")
    r = max(1, width // 2)
    for px, py in (pts[0], pts[-1]):
        draw.ellipse((px - r, py - r, px + r, py + r), fill=color)


SCRAPBOOK_HEADLINE_FONTS = [
    "/System/Library/AssetsV2/**/Hanzipen.ttc",
    "/System/Library/AssetsV2/**/Hannotate.ttc",
    "/System/Library/AssetsV2/**/YuppySC-Regular.otf",
    "/System/Library/AssetsV2/**/Yuanti.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
]

SCRAPBOOK_HAND_FONTS = [
    "/System/Library/AssetsV2/**/Hanzipen.ttc",
    "/System/Library/AssetsV2/**/Hannotate.ttc",
    "/System/Library/AssetsV2/**/YuppySC-Regular.otf",
    "/System/Library/AssetsV2/**/Yuanti.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
]


def _draw_soft_shadow_stroke(canvas_layer, draw_fn, shadow_rgba=(32, 20, 12, 42), offset=(2, 3), blur_r=4):
    """Draw vector strokes onto a temporary shadow layer, blur softly, then composite beneath foreground."""
    sh = Image.new("RGBA", canvas_layer.size, (0, 0, 0, 0))
    shd = ImageDraw.Draw(sh)
    draw_fn(shd, shadow_rgba, offset)
    sh = sh.filter(ImageFilter.GaussianBlur(radius=blur_r))
    canvas_layer.alpha_composite(sh, (0, 0))


def _draw_bezier_arrow(draw, p0, p1, p2, color, width, halo_color=None, head_len=24, canvas_layer=None, has_head=True):
    """Draw a clean, crisp hand-drawn quadratic Bezier curved arrow (zero muddy black halo)."""
    steps = 40
    pts = []
    for i in range(steps + 1):
        t = i / float(steps)
        mt = 1.0 - t
        x = mt * mt * p0[0] + 2.0 * mt * t * p1[0] + t * t * p2[0]
        y = mt * mt * p0[1] + 2.0 * mt * t * p1[1] + t * t * p2[1]
        pts.append((x, y))

    dx = p2[0] - p1[0]
    dy = p2[1] - p1[1]
    dist = math.hypot(dx, dy) or 1.0
    ux, uy = dx / dist, dy / dist
    ang = math.atan2(uy, ux)
    wing1 = (p2[0] - head_len * math.cos(ang - 0.54), p2[1] - head_len * math.sin(ang - 0.54))
    wing2 = (p2[0] - head_len * math.cos(ang + 0.54), p2[1] - head_len * math.sin(ang + 0.54))

    if canvas_layer is not None:
        def _sh_draw(sd, scol, off):
            ox, oy = off
            _draw_round_polyline(sd, [(px + ox, py + oy) for px, py in pts], scol, width + 1)
            if has_head:
                _draw_round_polyline(sd, [(wing1[0] + ox, wing1[1] + oy), (p2[0] + ox, p2[1] + oy), (wing2[0] + ox, wing2[1] + oy)], scol, width + 1)
        _draw_soft_shadow_stroke(canvas_layer, _sh_draw, shadow_rgba=(28, 18, 10, 34), offset=(1, 2), blur_r=3)

    _draw_round_polyline(draw, pts, color, width)
    if has_head:
        _draw_round_polyline(draw, [wing1, p2, wing2], color, width)


def _eval_catmull_rom(pts, samples_per_seg=18, alpha=0.5):
    """Centripetal Catmull-Rom spline through control points (zero overshoot on tight loops)."""
    if len(pts) < 2:
        return list(pts)
    ext = [
        (2 * pts[0][0] - pts[1][0], 2 * pts[0][1] - pts[1][1]),
        *pts,
        (2 * pts[-1][0] - pts[-2][0], 2 * pts[-1][1] - pts[-2][1]),
    ]
    out = []
    for i in range(1, len(ext) - 2):
        p0, p1, p2, p3 = ext[i - 1], ext[i], ext[i + 1], ext[i + 2]

        def tj(ti, pa, pb):
            d = math.hypot(pb[0] - pa[0], pb[1] - pa[1])
            return ti + max(1e-4, d ** alpha)

        t0 = 0.0
        t1 = tj(t0, p0, p1)
        t2 = tj(t1, p1, p2)
        t3 = tj(t2, p2, p3)
        for s in range(samples_per_seg):
            t = t1 + (t2 - t1) * (s / float(samples_per_seg))
            a1x = (t1 - t) / (t1 - t0) * p0[0] + (t - t0) / (t1 - t0) * p1[0]
            a1y = (t1 - t) / (t1 - t0) * p0[1] + (t - t0) / (t1 - t0) * p1[1]
            a2x = (t2 - t) / (t2 - t1) * p1[0] + (t - t1) / (t2 - t1) * p2[0]
            a2y = (t2 - t) / (t2 - t1) * p1[1] + (t - t1) / (t2 - t1) * p2[1]
            a3x = (t3 - t) / (t3 - t2) * p2[0] + (t - t2) / (t3 - t2) * p3[0]
            a3y = (t3 - t) / (t3 - t2) * p2[1] + (t - t2) / (t3 - t2) * p3[1]

            b1x = (t2 - t) / (t2 - t0) * a1x + (t - t0) / (t2 - t0) * a2x
            b1y = (t2 - t) / (t2 - t0) * a1y + (t - t0) / (t2 - t0) * a2y
            b2x = (t3 - t) / (t3 - t1) * a2x + (t - t1) / (t3 - t1) * a3x
            b2y = (t3 - t) / (t3 - t1) * a2y + (t - t1) / (t3 - t1) * a3y

            cx = (t2 - t) / (t2 - t1) * b1x + (t - t1) / (t2 - t1) * b2x
            cy = (t2 - t) / (t2 - t1) * b1y + (t - t1) / (t2 - t1) * b2y
            out.append((cx, cy))
    out.append(pts[-1])
    return out


def _draw_tapered_stroke(canvas_layer, pts, color, width, taper_start=0.12, taper_end=0.14, min_ratio=0.45, soft_blur=0.55):
    """Draw a smooth anti-aliased hand-drawn stroke with gentle start/end taper via alpha mask."""
    if len(pts) < 2:
        return
    cum = [0.0]
    for i in range(1, len(pts)):
        cum.append(cum[-1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
    total_len = cum[-1] or 1.0

    pad = int(math.ceil(width * 2.0 + 8))
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    x0 = max(0, int(math.floor(min(xs))) - pad)
    y0 = max(0, int(math.floor(min(ys))) - pad)
    x1 = min(canvas_layer.size[0], int(math.ceil(max(xs))) + pad)
    y1 = min(canvas_layer.size[1], int(math.ceil(max(ys))) + pad)
    if x1 <= x0 or y1 <= y0:
        return

    mask = Image.new("L", (x1 - x0, y1 - y0), 0)
    md = ImageDraw.Draw(mask)

    def _r_at(u):
        w_mul = 1.0
        if taper_start > 0 and u < taper_start:
            w_mul = min_ratio + (1.0 - min_ratio) * ((u / taper_start) ** 0.65)
        elif taper_end > 0 and u > (1.0 - taper_end):
            w_mul = min_ratio + (1.0 - min_ratio) * (((1.0 - u) / taper_end) ** 0.65)
        return max(1.0, (width * 0.5) * w_mul)

    prev_r = None
    prev_p = None
    for i in range(len(pts)):
        r = _r_at(cum[i] / total_len)
        px, py = pts[i][0] - x0, pts[i][1] - y0
        md.ellipse((px - r, py - r, px + r, py + r), fill=255)
        if prev_p is not None:
            dx, dy = px - prev_p[0], py - prev_p[1]
            seg_d = math.hypot(dx, dy)
            if seg_d > 0.5:
                nx, ny = -dy / seg_d, dx / seg_d
                md.polygon([
                    (prev_p[0] + nx * prev_r, prev_p[1] + ny * prev_r),
                    (px + nx * r, py + ny * r),
                    (px - nx * r, py - ny * r),
                    (prev_p[0] - nx * prev_r, prev_p[1] - ny * prev_r),
                ], fill=255)
        prev_r = r
        prev_p = (px, py)

    if soft_blur > 0:
        mask = mask.filter(ImageFilter.GaussianBlur(radius=soft_blur))

    alpha = color[3] if len(color) > 3 else 255
    if alpha < 255:
        mask = mask.point(lambda v: int(v * alpha / 255.0))
    fg = Image.new("RGBA", (x1 - x0, y1 - y0), (color[0], color[1], color[2], 255))
    fg.putalpha(mask)
    canvas_layer.alpha_composite(fg, (x0, y0))


def _draw_curly_tail_arrow(draw, p_start, p_end, loop_r, color, width, curl_dir=1.0, has_head=False, head_len=20, canvas_layer=None):
    """Draw 1:1 Xiaohongshu curly loop strokes: P2 cream S-arc + middle loop (no arrow) or P6 white loop + up-right V arrow."""
    x0 = min(p_start[0], p_end[0])
    y0 = min(p_start[1], p_end[1])
    bw = max(24.0, abs(p_end[0] - p_start[0]))
    bh = max(24.0, abs(p_end[1] - p_start[1]))

    if not has_head:
        # P2: top-right to bottom-left cream-yellow S-curve long arc with a small mid-loop, NO arrowhead
        mirror_x = curl_dir > 0
        norm = [
            (0.83, 0.09),
            (0.82, 0.24),
            (0.76, 0.38),
            (0.66, 0.50),
            (0.55, 0.55),
            (0.45, 0.53),
            (0.43, 0.46),
            (0.49, 0.415),
            (0.565, 0.45),
            (0.575, 0.54),
            (0.51, 0.65),
            (0.37, 0.76),
            (0.16, 0.86),
        ]
        ctrl = [(x0 + ((1.0 - nx) if mirror_x else nx) * bw, y0 + ny * bh) for nx, ny in norm]
        pts = _eval_catmull_rom(ctrl, samples_per_seg=18)
        if canvas_layer is not None:
            _draw_tapered_stroke(canvas_layer, pts, color, width, taper_start=0.10, taper_end=0.14, min_ratio=0.52, soft_blur=0.6)
        else:
            _draw_round_polyline(draw, pts, color, int(round(width)))
    else:
        # P6: bottom-left start -> small loop -> sweep up-right -> crisp open V arrowhead
        norm = [
            (0.04, 0.785),
            (0.19, 0.775),
            (0.32, 0.715),
            (0.385, 0.62),
            (0.370, 0.525),
            (0.285, 0.515),
            (0.255, 0.595),
            (0.335, 0.665),
            (0.475, 0.655),
            (0.605, 0.555),
            (0.695, 0.385),
            (0.742, 0.165),
        ]
        ctrl = [(x0 + nx * bw, y0 + ny * bh) for nx, ny in norm]
        pts = _eval_catmull_rom(ctrl, samples_per_seg=18)
        apex = (x0 + 0.755 * bw, y0 + 0.095 * bh)
        wing_l = (x0 + 0.585 * bw, y0 + 0.230 * bh)
        wing_r = (x0 + 0.855 * bw, y0 + 0.268 * bh)
        v_left = _eval_catmull_rom([wing_l, ((wing_l[0] + apex[0]) * 0.5, (wing_l[1] + apex[1]) * 0.5), apex], samples_per_seg=10)
        v_right = _eval_catmull_rom([apex, ((wing_r[0] + apex[0]) * 0.5, (wing_r[1] + apex[1]) * 0.5), wing_r], samples_per_seg=10)
        if canvas_layer is not None:
            _draw_tapered_stroke(canvas_layer, pts, color, width, taper_start=0.10, taper_end=0.06, min_ratio=0.60, soft_blur=0.5)
            _draw_tapered_stroke(canvas_layer, v_left, color, width * 1.12, taper_start=0.14, taper_end=0.0, min_ratio=0.78, soft_blur=0.5)
            _draw_tapered_stroke(canvas_layer, v_right, color, width * 1.12, taper_start=0.0, taper_end=0.14, min_ratio=0.78, soft_blur=0.5)
        else:
            _draw_round_polyline(draw, pts, color, int(round(width)))
            _draw_round_polyline(draw, [wing_l, apex, wing_r], color, int(round(width)))


def _draw_plump_ray_polygon(draw, p0, p1, r0, r1, color):
    """Draw a clean, crisp hand-drawn rounded-cap crayon/marker dash."""
    dx = p1[0] - p0[0]
    dy = p1[1] - p0[1]
    dist = math.hypot(dx, dy) or 1.0
    nx, ny = -dy / dist, dx / dist
    poly = [
        (p0[0] + nx * r0, p0[1] + ny * r0),
        (p1[0] + nx * r1, p1[1] + ny * r1),
        (p1[0] - nx * r1, p1[1] - ny * r1),
        (p0[0] - nx * r0, p0[1] - ny * r0),
    ]
    draw.polygon(poly, fill=color)
    draw.ellipse((p0[0] - r0, p0[1] - r0, p0[0] + r0, p0[1] + r0), fill=color)
    draw.ellipse((p1[0] - r1, p1[1] - r1, p1[0] + r1, p1[1] + r1), fill=color)


def _draw_ray_doodles(draw, cx, cy, base_angle_deg, length, color, width, halo_color=None, canvas_layer=None, tapered=False):
    """Draw 3 clean, crisp, rounded-cap Xiaohongshu highlight strokes (ZERO muddy dark border or heavy shadow)."""
    specs = [(-33.0, 0.74, 0.44, 0.94), (0.0, 1.06, 0.38, 1.00), (33.0, 0.70, 0.48, 0.92)]
    r_base = max(4.5, width * 0.62)
    for d_ang, len_mul, start_mul, thick_mul in specs:
        rad = math.radians(base_angle_deg + d_ang)
        s0 = length * start_mul
        s1 = s0 + length * len_mul
        p0 = (cx + s0 * math.cos(rad), cy + s0 * math.sin(rad))
        p1 = (cx + s1 * math.cos(rad), cy + s1 * math.sin(rad))
        if tapered:
            _draw_plump_ray_polygon(draw, p0, p1, r_base * 0.42 * thick_mul, r_base * 0.95 * thick_mul, color)
        else:
            r = r_base * thick_mul
            _draw_plump_ray_polygon(draw, p0, p1, r * 0.88, r * 1.02, color)


def _draw_hand_heart(draw, cx, cy, size, color, width, halo_color=None, tilt_rad=0.0, canvas_layer=None, with_side_ticks=False):
    """Draw a charming 1:1 hand-drawn unclosed lopsided outline heart (♡) matching reference P6 (+ optional 3 right dashes)."""
    # Local coordinates normalized around heart center (0, 0), span ~1.0 x 1.0
    s1_a = [
        (-0.37, -0.46),
        (-0.45, -0.18),
        (-0.36, 0.12),
        (-0.20, 0.36),
        (-0.07, 0.50),
    ]
    s1_b = [
        (-0.07, 0.50),
        (0.10, 0.40),
        (0.26, 0.25),
    ]
    s2_a = [
        (-0.05, -0.48),
        (0.02, -0.28),
        (0.03, -0.08),
    ]
    s2_b = [
        (0.03, -0.08),
        (0.18, -0.32),
        (0.40, -0.42),
        (0.53, -0.26),
        (0.48, -0.04),
        (0.37, 0.12),
    ]

    ca, sa = math.cos(tilt_rad), math.sin(tilt_rad)

    def _xform(norm_pts):
        out = []
        for nx, ny in norm_pts:
            sx, sy = nx * size, ny * size
            rx = sx * ca - sy * sa
            ry = sx * sa + sy * ca
            out.append((cx + rx, cy + ry))
        return out

    pts1a = _eval_catmull_rom(_xform(s1_a), samples_per_seg=14)
    pts1b = _eval_catmull_rom(_xform(s1_b), samples_per_seg=12)
    pts2a = _eval_catmull_rom(_xform(s2_a), samples_per_seg=12)
    pts2b = _eval_catmull_rom(_xform(s2_b), samples_per_seg=14)

    def _emit_stroke(pts, col, w, ts=0.16, te=0.16, mr=0.52, blur=0.5):
        if canvas_layer is not None:
            _draw_tapered_stroke(canvas_layer, pts, col, w, taper_start=ts, taper_end=te, min_ratio=mr, soft_blur=blur)
        else:
            _draw_round_polyline(draw, pts, col, max(2, int(round(w))))

    if halo_color is not None:
        hw = width + max(3, int(width * 0.8))
        _emit_stroke(pts1a, halo_color, hw, ts=0.16, te=0.0, mr=0.58)
        _emit_stroke(pts1b, halo_color, hw * 0.92, ts=0.0, te=0.72, mr=0.18)
        _emit_stroke(pts2a, halo_color, hw * 0.96, ts=0.20, te=0.0, mr=0.55)
        _emit_stroke(pts2b, halo_color, hw * 1.04, ts=0.0, te=0.22, mr=0.48)

    _emit_stroke(pts1a, color, width, ts=0.16, te=0.0, mr=0.58)
    _emit_stroke(pts1b, color, width * 0.92, ts=0.0, te=0.75, mr=0.14, blur=0.6)
    _emit_stroke(pts2a, color, width * 0.96, ts=0.20, te=0.0, mr=0.55)
    _emit_stroke(pts2b, color, width * 1.04, ts=0.0, te=0.22, mr=0.48)

    if with_side_ticks:
        # 3 short dashes on the right matching reference P6: top '/', mid '-', bottom-right '\'
        tick_specs = [
            [(0.91, -0.26), (1.09, -0.36)],
            [(0.88, 0.07), (1.07, 0.10)],
            [(0.67, 0.45), (0.73, 0.56)],
        ]
        for pa, pb in tick_specs:
            mid = ((pa[0] + pb[0]) * 0.5, (pa[1] + pb[1]) * 0.5)
            pts_t = _eval_catmull_rom(_xform([pa, mid, pb]), samples_per_seg=8)
            _emit_stroke(pts_t, color, width * 1.18, ts=0.08, te=0.08, mr=0.86, blur=0.45)


def _draw_wavy_underline(draw, x0, y0, x1, amp, cycles, color, width):
    """Draw a cute hand-drawn wavy squiggle underline (~~~~~) like inside P6 bottom-left sticker."""
    pts = []
    n = 48
    for i in range(n + 1):
        u = i / float(n)
        px = x0 + (x1 - x0) * u
        py = y0 + math.sin(u * math.pi * 2.0 * cycles) * amp
        pts.append((px, py))
    _draw_round_polyline(draw, pts, color, width)


def _draw_hand_underline_stroke(draw, x0, y0, x1, y1, color, width, canvas_layer=None):
    """Draw a 1:1 tapered translucent dry-brush butter-yellow highlighter underline (thin pointed ends, plump middle)."""
    if canvas_layer is None:
        pts = []
        n = 28
        mx = (x0 + x1) * 0.5
        my = (y0 + y1) * 0.5 - abs(x1 - x0) * 0.025
        for i in range(n + 1):
            t = i / float(n)
            mt = 1.0 - t
            px = mt * mt * x0 + 2.0 * mt * t * mx + t * t * x1
            py = mt * mt * y0 + 2.0 * mt * t * my + t * t * y1
            pts.append((px, py))
        _draw_round_polyline(draw, pts, color, int(round(width)))
        return

    thickness = float(width)
    dx = x1 - x0
    dy = y1 - y0
    length = math.hypot(dx, dy) or 1.0
    ux, uy = dx / length, dy / length
    nx, ny = -uy, ux

    pad = int(math.ceil(thickness * 2.2 + 12))
    bx0 = max(0, int(math.floor(min(x0, x1))) - pad)
    by0 = max(0, int(math.floor(min(y0, y1))) - pad)
    bx1 = min(canvas_layer.size[0], int(math.ceil(max(x0, x1))) + pad)
    by1 = min(canvas_layer.size[1], int(math.ceil(max(y0, y1))) + pad)
    if bx1 <= bx0 or by1 <= by0:
        return

    mw, mh = bx1 - bx0, by1 - by0

    def _draw_tapered_ribbon(u_start, u_end, v_off, peak_half_w, peak_alpha, arch_mul=0.010, seed=0.0, exp_l=0.85, exp_r=0.65):
        n_steps = 48
        top_pts = []
        bot_pts = []
        for i in range(n_steps + 1):
            frac = i / float(n_steps)
            u = u_start + (u_end - u_start) * frac
            taper = math.sin(frac * math.pi) ** (exp_l if frac < 0.5 else exp_r)
            wob = (math.sin(frac * math.pi * 5.0 + seed) * 0.09 + math.cos(frac * math.pi * 11.0 + seed * 1.7) * 0.05) * peak_half_w
            arch = -math.sin(frac * math.pi) * length * arch_mul
            hw = max(0.5, peak_half_w * taper)
            cx = (x0 + ux * (u * length) + nx * (v_off + arch + wob)) - bx0
            cy = (y0 + uy * (u * length) + ny * (v_off + arch + wob)) - by0
            top_pts.append((cx - nx * hw, cy - ny * hw))
            bot_pts.append((cx + nx * hw, cy + ny * hw))
        poly = top_pts + list(reversed(bot_pts))
        tmp = Image.new("L", (mw, mh), 0)
        ImageDraw.Draw(tmp).polygon(poly, fill=int(peak_alpha))
        return tmp

    l1 = _draw_tapered_ribbon(0.01, 0.96, -thickness * 0.16, thickness * 0.25, 232, arch_mul=0.010, seed=0.7)
    l2 = _draw_tapered_ribbon(0.22, 0.89, thickness * 0.22, thickness * 0.21, 212, arch_mul=0.004, seed=2.4)
    fibers = [
        (0.04, 0.94, -thickness * 0.26, thickness * 0.08, 175, 1.3),
        (0.12, 0.86, -thickness * 0.04, thickness * 0.11, 225, 3.1),
        (0.26, 0.80, thickness * 0.12, thickness * 0.10, 195, 4.7),
        (0.30, 0.78, thickness * 0.30, thickness * 0.08, 165, 6.2),
    ]
    mask = ImageChops.lighter(l1, l2)
    for us, ue, vo, hw, al, sd in fibers:
        fl = _draw_tapered_ribbon(us, ue, vo, hw, al, arch_mul=0.008, seed=sd)
        mask = ImageChops.lighter(mask, fl)

    gap = Image.new("L", (mw, mh), 0)
    gd = ImageDraw.Draw(gap)
    for gu0, gu1, gvo, gw_mul, gal in (
        (0.56, 0.93, thickness * 0.05, 0.13, 145),
        (0.16, 0.50, thickness * 0.06, 0.08, 70),
    ):
        g_pts = []
        for i in range(18):
            f = i / 17.0
            u = gu0 + f * (gu1 - gu0)
            gx = (x0 + ux * (u * length) + nx * gvo) - bx0
            gy = (y0 + uy * (u * length) + ny * gvo) - by0
            g_pts.append((gx, gy))
        gd.line(g_pts, fill=gal, width=max(2, int(thickness * gw_mul)))
    gap = gap.filter(ImageFilter.GaussianBlur(radius=max(0.8, thickness * 0.04)))
    mask = ImageChops.subtract(mask, gap)

    mask = mask.filter(ImageFilter.GaussianBlur(radius=max(0.8, thickness * 0.045)))
    alpha = color[3] if len(color) > 3 else 196
    mask = mask.point(lambda v: int(v * alpha / 255.0))
    fg = Image.new("RGBA", (mw, mh), (color[0], color[1], color[2], 255))
    fg.putalpha(mask)
    canvas_layer.alpha_composite(fg, (bx0, by0))


def _draw_cute_smile_emoji(canvas_layer, cx, cy, size):
    """Draw a crisp 2x vector blushing smiling face emoji (😊) matching reference P6 bottom-left."""
    r = size * 0.48
    d = ImageDraw.Draw(canvas_layer)
    # Soft golden face with subtle rim
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(255, 214, 98, 255), outline=(238, 178, 56, 255), width=max(2, int(size * 0.04)))
    # Top-left soft highlight
    d.ellipse((cx - r * 0.55, cy - r * 0.65, cx + r * 0.15, cy - r * 0.25), fill=(255, 232, 148, 160))
    # Rosy pink cheeks
    ch_r = r * 0.24
    d.ellipse((cx - r * 0.64 - ch_r, cy + r * 0.04 - ch_r * 0.7, cx - r * 0.64 + ch_r, cy + r * 0.04 + ch_r * 0.7), fill=(255, 144, 128, 165))
    d.ellipse((cx + r * 0.64 - ch_r, cy + r * 0.04 - ch_r * 0.7, cx + r * 0.64 + ch_r, cy + r * 0.04 + ch_r * 0.7), fill=(255, 144, 128, 165))
    # Happy curved eyes (^ ^)
    ew = max(2, int(size * 0.065))
    eye_col = (94, 56, 30, 255)
    for side in (-1.0, 1.0):
        ex = cx + side * r * 0.34
        ey = cy - r * 0.14
        er = r * 0.17
        e_pts = [(ex - er + (k / 10.0) * er * 2.0, ey - math.sin((k / 10.0) * math.pi) * er * 0.72) for k in range(11)]
        _draw_round_polyline(d, e_pts, eye_col, ew)
    # Cute gentle smile curve (◡)
    sr = r * 0.30
    sy = cy + r * 0.18
    s_pts = [(cx - sr + (k / 14.0) * sr * 2.0, sy + math.sin((k / 14.0) * math.pi) * sr * 0.65) for k in range(15)]
    _draw_round_polyline(d, s_pts, eye_col, ew)


def _draw_dry_brush_ribbon(canvas_layer, x0, y0, x1, y1, fill=(247, 220, 112, 248), tilt_deg=4.2, seed=1.0):
    """
    1:1 replica of reference P1 & P5 yellow dry-brush highlighter stripe:
    Straight-ish tilted gouache/crayon stroke with feathered horizontal paint bristles on left & right ends
    and subtle hand-painted edge texture (NOT a smooth oval/ellipse!).
    """
    bw = max(50.0, float(x1 - x0))
    bh = max(28.0, float(y1 - y0))
    bristle_ext = bh * 0.42
    pad = max(44, int(bh * 0.85))
    tmp_w = int(bw + pad * 2)
    tmp_h = int(bh + pad * 2)

    mask = Image.new("L", (tmp_w, tmp_h), 0)
    md = ImageDraw.Draw(mask)

    # Core horizontal stroke with very subtle organic hand-painted top/bottom roughness
    pts = []
    n_s = 32
    for i in range(n_s + 1):
        u = i / float(n_s)
        px = pad + u * bw
        rough = math.sin(u * math.pi * 6.0 + seed) * bh * 0.025 + math.cos(u * math.pi * 11.0 + seed * 1.7) * bh * 0.015
        pts.append((px, pad + bh * 0.05 + rough))
    for i in range(n_s, -1, -1):
        u = i / float(n_s)
        px = pad + u * bw
        rough = math.sin(u * math.pi * 7.0 + seed * 2.3) * bh * 0.025 + math.cos(u * math.pi * 13.0 + seed) * bh * 0.015
        pts.append((px, pad + bh * 0.95 + rough))
    md.polygon(pts, fill=255)

    # Dense painterly dry-brush bristle ends (tight overlapping paint notches, never comb-like gaps!)
    bristle_ext = bh * 0.24
    n_bristles = 11
    for b in range(n_bristles):
        frac = (b + 0.5) / float(n_bristles)
        by = pad + bh * (0.09 + frac * 0.82)
        edge_bell = math.sin(frac * math.pi) ** 0.45
        l_len = bristle_ext * (0.32 + 0.68 * edge_bell * (0.72 + 0.28 * math.sin(b * 2.5 + seed * 3.1)))
        r_len = bristle_ext * (0.32 + 0.68 * edge_bell * (0.72 + 0.28 * math.cos(b * 3.1 + seed * 1.9)))
        b_thick = max(5, int(bh * (0.145 + 0.045 * math.sin(b * 1.7 + seed))))
        _draw_round_polyline(md, [(pad - l_len, by), (pad + bh * 0.24, by)], 255, b_thick)
        _draw_round_polyline(md, [(pad + bw - bh * 0.24, by), (pad + bw + r_len, by)], 255, b_thick)

    mask = mask.filter(ImageFilter.GaussianBlur(radius=0.8))
    fg = Image.new("RGBA", (tmp_w, tmp_h), (0, 0, 0, 0))
    fg.paste(Image.new("RGBA", (tmp_w, tmp_h), fill), (0, 0), mask)
    if abs(tilt_deg) > 0.1:
        fg = fg.rotate(tilt_deg, resample=Image.Resampling.BICUBIC, expand=False)
    canvas_layer.alpha_composite(fg, (int(x0 - pad), int(y0 - pad)))


def _draw_soft_airbrush_mist(canvas_layer, cx, cy, rx, ry, alpha=236, edge_side=None):
    """
    1:1 replica of reference P3: warm milky-white wide-brush wash anchored flush to the outer edge
    (solid-ish creamy white to the edge so dark text pops clearly, with a soft semi-transparent
    slanted milky brush feather on the inner/top/bottom sides facing the subject).
    """
    cw, ch = canvas_layer.size
    if edge_side in ("right", "left"):
        # Compute patch bounds with generous vertical breathing room (covers text + highlighter + heart)
        top_y = cy - ry * 1.05
        bot_y = cy + ry * 1.18
        h_patch = max(80.0, bot_y - top_y)
        blur_core = max(16, int(h_patch * 0.075))
        blur_outer = max(32, int(h_patch * 0.16))
        slant = h_patch * 0.085  # gentle upward slant toward the outer edge, matching reference screenshot

        # Build organic slanted brush polygon extending well past the outer edge so outer edge stays rich & solid
        ext = blur_outer * 3
        if edge_side == "right":
            in_x = max(0.0, cx - rx * 0.98)
            outer_x = float(cw + ext)
            # Core body polygon (right-anchored, gentle organic slant on inner/top/bottom edges)
            core_poly = [
                (in_x + rx * 0.14, top_y + slant),
                (cx + rx * 0.15, top_y + slant * 0.35),
                (outer_x, top_y - slant * 0.45),
                (outer_x, bot_y - slant * 0.30),
                (cx + rx * 0.10, bot_y + slant * 0.25),
                (in_x - rx * 0.04, bot_y + slant * 0.65),
                (in_x + rx * 0.02, cy + ry * 0.10),
            ]
            # Wider softer translucent inner brush feather polygon (extends slightly further left for soft brush transition)
            soft_poly = [
                (in_x - rx * 0.06, top_y + slant * 1.05),
                (cx + rx * 0.15, top_y + slant * 0.25),
                (outer_x, top_y - slant * 0.55),
                (outer_x, bot_y - slant * 0.20),
                (cx + rx * 0.10, bot_y + slant * 0.35),
                (in_x - rx * 0.22, bot_y + slant * 0.72),
                (in_x - rx * 0.14, cy + ry * 0.08),
            ]
        else:
            in_x = min(float(cw), cx + rx * 0.98)
            outer_x = float(-ext)
            core_poly = [
                (outer_x, top_y - slant * 0.45),
                (cx - rx * 0.15, top_y + slant * 0.35),
                (in_x - rx * 0.14, top_y + slant),
                (in_x - rx * 0.02, cy + ry * 0.10),
                (in_x + rx * 0.04, bot_y + slant * 0.65),
                (cx - rx * 0.10, bot_y + slant * 0.25),
                (outer_x, bot_y - slant * 0.30),
            ]
            soft_poly = [
                (outer_x, top_y - slant * 0.55),
                (cx - rx * 0.15, top_y + slant * 0.25),
                (in_x + rx * 0.06, top_y + slant * 1.05),
                (in_x + rx * 0.14, cy + ry * 0.08),
                (in_x + rx * 0.22, bot_y + slant * 0.72),
                (cx - rx * 0.10, bot_y + slant * 0.35),
                (outer_x, bot_y - slant * 0.20),
            ]

        # Render in a padded temporary mask so outer-edge pixels are 100% unaffected by canvas border clipping
        pad_x = ext
        pad_y = blur_outer * 2
        mw = cw + pad_x * 2
        mh = ch + pad_y * 2

        def _shift(poly):
            return [(px + pad_x, py + pad_y) for px, py in poly]

        m_core = Image.new("L", (mw, mh), 0)
        ImageDraw.Draw(m_core).polygon(_shift(core_poly), fill=min(255, int(alpha)))
        m_core = m_core.filter(ImageFilter.GaussianBlur(radius=blur_core))

        m_soft = Image.new("L", (mw, mh), 0)
        ImageDraw.Draw(m_soft).polygon(_shift(soft_poly), fill=min(255, int(alpha * 0.52)))
        m_soft = m_soft.filter(ImageFilter.GaussianBlur(radius=blur_outer))

        mask = ImageChops.lighter(m_core, m_soft).crop((pad_x, pad_y, pad_x + cw, pad_y + ch))
        mist = Image.new("RGBA", (cw, ch), (250, 248, 245, 255))
        mist.putalpha(mask)
        canvas_layer.alpha_composite(mist, (0, 0))
        return

    # Fallback: radial milky-white airbrush mist
    blur_r = max(36, int(min(rx, ry) * 0.42))
    tmp_w = int(rx * 2 + blur_r * 5)
    tmp_h = int(ry * 2 + blur_r * 5)
    mcx = tmp_w * 0.5
    mcy = tmp_h * 0.5
    mask = Image.new("L", (tmp_w, tmp_h), 0)
    md = ImageDraw.Draw(mask)
    md.ellipse((mcx - rx * 0.92, mcy - ry * 0.88, mcx + rx * 0.92, mcy + ry * 0.88), fill=alpha)
    md.ellipse((mcx - rx * 0.55, mcy - ry * 0.55, mcx + rx * 0.85, mcy + ry * 0.72), fill=min(255, int(alpha * 1.08)))
    mask = mask.filter(ImageFilter.GaussianBlur(radius=blur_r))
    mist = Image.new("RGBA", (tmp_w, tmp_h), (0, 0, 0, 0))
    mist.paste(Image.new("RGBA", (tmp_w, tmp_h), (255, 254, 250, 255)), (0, 0), mask)
    canvas_layer.alpha_composite(mist, (int(cx - mcx), int(cy - mcy)))


def _draw_stepped_pill_sticker(canvas_layer, x0, y0, lines, font, line_gap, pad_x, pad_y, fill, align="left", tilt_deg=1.6, letter_space=2):
    """
    1:1 replica of reference P2 (warm cream #FCF2D3) & P4 (clean white #FFFDF9) Xiaohongshu stepped fused pill sticker!
    Each line gets its own snug rounded bar fused seamlessly into the next line (no mechanical box, no grey border).
    """
    widths = []
    heights = []
    for ln in lines:
        lw, lh = _measure_spaced_line(ln, font, letter_space)
        widths.append(lw)
        heights.append(lh)
    max_w = max(widths) if widths else 80
    total_h = sum(heights) + line_gap * max(0, len(lines) - 1)
    bw = max_w + pad_x * 2
    bh = total_h + pad_y * 2
    pad = max(36, int(pad_y * 1.8))
    tmp_w = int(bw + pad * 2)
    tmp_h = int(bh + pad * 2)

    mask = Image.new("L", (tmp_w, tmp_h), 0)
    md = ImageDraw.Draw(mask)

    cur_y = pad + pad_y
    rects = []
    for idx, (lw, lh) in enumerate(zip(widths, heights)):
        bar_w = lw + pad_x * 2
        if align == "center":
            rx0 = pad + (bw - bar_w) * 0.5
        elif align == "right":
            rx0 = pad + (bw - bar_w)
        else:
            rx0 = pad
        ry0 = cur_y - pad_y * 0.78
        ry1 = cur_y + lh + pad_y * 0.78
        rad = max(14, int((ry1 - ry0) * 0.44))
        md.rounded_rectangle((rx0, ry0, rx0 + bar_w, ry1), radius=rad, fill=255)
        rects.append((rx0, ry0, rx0 + bar_w, ry1))
        cur_y += lh + line_gap

    # Smoothly fuse overlapping bar seams
    if len(rects) >= 2:
        for i in range(len(rects) - 1):
            a, b = rects[i], rects[i + 1]
            ov_x0 = max(a[0], b[0]) + 4
            ov_x1 = min(a[2], b[2]) - 4
            if ov_x1 > ov_x0:
                md.rectangle((ov_x0, a[1] + (a[3] - a[1]) * 0.45, ov_x1, b[1] + (b[3] - b[1]) * 0.55), fill=255)

    # Very gentle soft shadow + crisp matte cream/white sticker
    sh = Image.new("RGBA", (tmp_w, tmp_h), (0, 0, 0, 0))
    sh.paste(Image.new("RGBA", (tmp_w, tmp_h), (36, 26, 16, 26)), (2, 4), mask)
    sh = sh.filter(ImageFilter.GaussianBlur(radius=6))

    fg = Image.new("RGBA", (tmp_w, tmp_h), (0, 0, 0, 0))
    fg.paste(Image.new("RGBA", (tmp_w, tmp_h), fill), (0, 0), mask)
    comp = Image.alpha_composite(sh, fg)

    # Draw text directly onto comp BEFORE rotating so text & sticker tilt in exact lockstep!
    cd = ImageDraw.Draw(comp)
    ink = (42, 34, 30, 255)
    cur_y = pad + pad_y
    for ln, lw, lh in zip(lines, widths, heights):
        if align == "center":
            tx = pad + (bw - lw) * 0.5
        elif align == "right":
            tx = pad + bw - pad_x - lw
        else:
            tx = pad + pad_x
        _draw_spaced_line(cd, tx, cur_y, ln, font, ink, letter_space=letter_space)
        cur_y += lh + line_gap

    if abs(tilt_deg) > 0.1:
        comp = comp.rotate(tilt_deg, resample=Image.Resampling.BICUBIC, expand=False)
    canvas_layer.alpha_composite(comp, (int(x0 - pad), int(y0 - pad)))
    return bw, bh


def _draw_s_curve_summary_sticker(canvas_layer, x0, y0, lines, font, line_gap, pad_x, pad_y, fill=(255, 252, 245, 236), tilt_deg=4.0, letter_space=2, emoji_size=0):
    """
    1:1 replica of reference P6 bottom-left organic S-curve cream sticker:
    Smooth asymmetric kidney/S-curve blob + crisp dark handwritten lines + cute vector 😊 emoji +
    playful butter-yellow wavy squiggle (~~~~~) tucked along bottom edge + 3 tiny yellow rays on top!
    """
    widths = []
    heights = []
    for idx, ln in enumerate(lines):
        lw, lh = _measure_spaced_line(ln, font, letter_space)
        if idx == len(lines) - 1 and emoji_size > 0:
            lw += int(emoji_size * 1.18)
        widths.append(lw)
        heights.append(lh)
    max_w = max(widths) if widths else 120
    total_h = sum(heights) + line_gap * max(0, len(lines) - 1)
    bw = max_w + pad_x * 2
    bh = total_h + pad_y * 2 + int(line_gap * 0.7)
    pad = max(48, int(min(bw, bh) * 0.36))
    tmp_w = int(bw + pad * 2)
    tmp_h = int(bh + pad * 2)
    cx = tmp_w * 0.5
    cy = tmp_h * 0.5
    rx = bw * 0.56
    ry = bh * 0.57

    # Sculpted S-curve / kidney organic contour (exact silhouette of reference P6 bottom-left!)
    pts = []
    n_pts = 96
    for i in range(n_pts):
        ang = (i / float(n_pts)) * 2.0 * math.pi
        ca, sa = math.cos(ang), math.sin(ang)
        p_exp = 0.76
        bx = (abs(ca) ** p_exp) * (1.0 if ca >= 0 else -1.0)
        by = (abs(sa) ** p_exp) * (1.0 if sa >= 0 else -1.0)
        # Gentle bottom-right indent + fuller left-bottom & top-right organic sweep
        indent = 1.0 - 0.12 * math.exp(-(((ang - 1.15) / 0.55) ** 2))
        top_pinch = 1.0 - 0.07 * math.exp(-(((ang - 4.45) / 0.65) ** 2))
        wobble = (1.0 + 0.055 * math.sin(ang * 2.0 + 0.5) + 0.04 * math.cos(ang * 3.0 - 0.4)) * indent * top_pinch
        px = cx + bx * rx * wobble
        py = cy + by * ry * wobble - bx * bh * 0.05
        pts.append((px, py))

    mask = Image.new("L", (tmp_w, tmp_h), 0)
    ImageDraw.Draw(mask).polygon(pts, fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(radius=1.5))

    comp = Image.new("RGBA", (tmp_w, tmp_h), (0, 0, 0, 0))
    comp.paste(Image.new("RGBA", (tmp_w, tmp_h), fill), (0, 0), mask)
    cd = ImageDraw.Draw(comp)

    # Butter-yellow wavy squiggle ~~~~~ tucked along the bottom inside the sticker!
    sq_y = pad + pad_y + total_h + int(line_gap * 0.52)
    _draw_wavy_underline(cd, pad + pad_x * 0.85, sq_y, pad + bw - pad_x * 1.15, max(4, int(line_gap * 0.22)), 4.5, (246, 218, 108, 220), max(4, int(line_gap * 0.22)))

    # Crisp dark handwritten lines + cute vector smiling emoji 😊 at end of line 2
    ink = (42, 34, 30, 255)
    cur_y = pad + pad_y * 0.92
    for idx, (ln, lw, lh) in enumerate(zip(lines, widths, heights)):
        tx = pad + pad_x
        _draw_spaced_line(cd, tx, cur_y, ln, font, ink, letter_space=letter_space)
        if idx == len(lines) - 1 and emoji_size > 0:
            raw_w, _ = _measure_spaced_line(ln, font, letter_space)
            _draw_cute_smile_emoji(comp, tx + raw_w + emoji_size * 0.62, cur_y + lh * 0.52, emoji_size)
        cur_y += lh + line_gap

    if abs(tilt_deg) > 0.1:
        comp = comp.rotate(tilt_deg, resample=Image.Resampling.BICUBIC, expand=False)
    canvas_layer.alpha_composite(comp, (int(x0 - pad), int(y0 - pad)))
    return bw, bh


def _measure_spaced_line(text, font, letter_space=2, stroke_width=0):
    if not text:
        return 0, 0
    total_w = 0
    max_h = 0
    for idx, ch in enumerate(text):
        bb = font.getbbox(ch, stroke_width=stroke_width)
        adv = font.getlength(ch)
        cw = max(adv, bb[2] - bb[0])
        total_w += cw + (letter_space if idx < len(text) - 1 else 0)
        max_h = max(max_h, bb[3] - bb[1])
    return int(round(total_w)), int(round(max_h))


def _draw_spaced_line(draw, x, y, text, font, fill, letter_space=2, stroke_width=0, stroke_fill=None, inner_bold=0, bounce=False):
    cur_x = float(x)
    # Reference ascent from whole string so baseline stays aligned
    ref_bb = font.getbbox(text or "国", stroke_width=max(stroke_width, inner_bold))
    base_top = ref_bb[1]
    for idx, ch in enumerate(text):
        dy = (math.sin(idx * 1.9 + 0.5) * (ref_bb[3] - ref_bb[1]) * 0.032) if bounce else 0.0
        ty = y - base_top + dy
        if stroke_width > 0 and stroke_fill is not None:
            draw.text((cur_x, ty), ch, font=font, fill=fill, stroke_width=stroke_width, stroke_fill=stroke_fill)
            if inner_bold > 0:
                draw.text((cur_x, ty), ch, font=font, fill=fill, stroke_width=inner_bold, stroke_fill=fill)
        elif inner_bold > 0:
            draw.text((cur_x, ty), ch, font=font, fill=fill, stroke_width=inner_bold, stroke_fill=fill)
        else:
            draw.text((cur_x, ty), ch, font=font, fill=fill)
        bb = font.getbbox(ch, stroke_width=max(stroke_width, inner_bold))
        adv = font.getlength(ch)
        cur_x += max(adv, bb[2] - bb[0]) + letter_space


def _draw_text_block(draw, x, y, lines, font, fill, line_gap, align="left", box_w=0, stroke_width=0, stroke_fill=None, inner_bold=0, letter_space=2, indents=None):
    cur_y = y
    for idx, ln in enumerate(lines):
        tw, th = _measure_spaced_line(ln, font, letter_space=letter_space, stroke_width=max(stroke_width, inner_bold))
        ind = indents[idx] if (indents and idx < len(indents)) else 0
        if align == "center" and box_w > 0:
            tx = x + (box_w - tw) / 2.0 + ind
        elif align == "right" and box_w > 0:
            tx = x + (box_w - tw) + ind
        else:
            tx = x + ind
        _draw_spaced_line(draw, tx, cur_y, ln, font, fill, letter_space=letter_space, stroke_width=stroke_width, stroke_fill=stroke_fill, inner_bold=inner_bold)
        cur_y += th + line_gap


def _measure_text_block(lines, font, line_gap, stroke_width=0, letter_space=2):
    max_w = 0
    total_h = 0
    for idx, ln in enumerate(lines):
        tw, th = _measure_spaced_line(ln, font, letter_space=letter_space, stroke_width=stroke_width)
        max_w = max(max_w, tw)
        total_h += th + (line_gap if idx < len(lines) - 1 else 0)
    return max_w, total_h


def _split_scrapbook_phrases(text, limit=3):
    raw = str(text or "").strip()
    if not raw:
        return []
    parts = []
    buf = ""
    for ch in raw:
        if ch in "\n|｜/；;。！？,，、":
            if buf.strip():
                parts.append(buf.strip())
            buf = ""
        else:
            buf += ch
    if buf.strip():
        parts.append(buf.strip())
    return parts[:limit]


def _draw_hand_checkmark(draw, cx, cy, size, color, width):
    """Draw a crisp hand-written vector checkmark ✓ (never relies on font glyph coverage)."""
    p0 = (cx - size * 0.36, cy + size * 0.02)
    p1 = (cx - size * 0.06, cy + size * 0.34)
    p2 = (cx + size * 0.44, cy - size * 0.34)
    _draw_round_polyline(draw, [p0, p1, p2], color, width)


def _fit_scrapbook_aspect(img, aspect_ratio):
    """Normalize image to target aspect ratio (e.g. 3:4) cleanly BEFORE placing overlays so nothing ever clips."""
    target_ar = parse_aspect_ratio(aspect_ratio)
    if target_ar is None:
        return img
    w, h = img.size
    cur_ar = w / float(max(1, h))
    # Only crop/adjust when noticeably wider than target (e.g. 1:1 square photo used in 3:4 note)
    if cur_ar > target_ar * 1.06:
        new_w = max(1, int(round(h * target_ar)))
        left = max(0, (w - new_w) // 2)
        return img.crop((left, 0, left + new_w, h))
    return img


def render_scrapbook_slide(orig_img, headline, subline="", slide_index=0, total_slides=1, slide_role="", summary_items=None, callouts=None, aspect_ratio=""):
    """
    0-credit Xiaohongshu/Xingtu cohesive scrapbook full-set compositor (2x supersampled RGBA overlay).
    100% preserves original photo pixels; automatically switches role layout across the set:
      - P1 (cover): bold tilted outlined headline + warm butter-yellow highlighter banner + curved arrow + rays
      - P2 (cloud_callout): fluffy cream cloud speech bubble in cleanest upper corner + curved arrow to subject
      - P3 (margin_note): hand-lettered margin note in cleanest side space (auto contrast) + curved arrow + outline heart
      - P4 (frosted_tag): frosted cream rounded note card in cleanest lower corner + upward curved arrow + yellow rays
      - P5 (dual_highlight): tilted outlined headline with yellow highlighter underline + 2 yellow step capsules + arrows
      - Last (summary): tilted sticky-note checklist with translucent washi tape + bottom cloud takeaway + doodles
    """
    work_img = _fit_scrapbook_aspect(orig_img.convert("RGBA"), aspect_ratio)
    orig_w, orig_h = work_img.size
    if orig_w < 780:
        scale_up = 960.0 / float(max(1, orig_w))
        work_img = work_img.resize((960, int(round(orig_h * scale_up))), Image.Resampling.LANCZOS)
    elif orig_w > 1440:
        # Cap giant 4K originals to crisp 1080px width so 2x supersampling stays fast (~0.25s) and razor sharp
        scale_dn = 1080.0 / float(orig_w)
        work_img = work_img.resize((1080, int(round(orig_h * scale_dn))), Image.Resampling.LANCZOS)
    w, h = work_img.size

    # Resolve role
    role = str(slide_role or "").strip().lower()
    valid_roles = ("cover", "cloud_callout", "margin_note", "frosted_tag", "dual_highlight", "summary")
    if role not in valid_roles:
        if int(slide_index) <= 0:
            role = "cover"
        elif int(total_slides) >= 3 and int(slide_index) >= int(total_slides) - 1:
            role = "summary"
        else:
            cycle = ["cloud_callout", "margin_note", "frosted_tag", "dual_highlight"]
            role = cycle[(int(slide_index) - 1) % len(cycle)]

    h_text = str(headline or "").strip()
    s_text = str(subline or "").strip()
    if not h_text and s_text and role != "summary":
        h_text, s_text = s_text, ""

    # Analyze clean zones & focal center on original image
    region = _analyze_scrapbook_regions(work_img)
    zones = region["zones"]
    subj_nx, subj_ny = region["subject"]

    # 2x supersampled overlay for crisp curves & rotation
    sc = 2
    sw, sh = w * sc, h * sc
    ov = Image.new("RGBA", (sw, sh), (0, 0, 0, 0))
    od = ImageDraw.Draw(ov)

    # Cohesive warm cream scrapbook palette (exact 1:1 sampled colors from reference screenshot)
    INK = (40, 33, 30, 255)            # #28211E crisp warm charcoal-black
    CREAM_WHITE = (255, 255, 255, 255)
    CREAM_P2 = (252, 242, 211, 246)    # #FCF2D3 warm butter-cream stepped sticker (P2)
    WHITE_P4 = (255, 253, 249, 244)    # #FFFDF9 crisp warm off-white stepped sticker (P4)
    CREAM_P6 = (255, 252, 245, 236)    # #FFFCF5 organic S-curve sticker (P6)
    YELLOW = (247, 220, 112, 250)      # #F7DC70 bright butter-yellow dry-brush ribbon
    YELLOW_RAY = (248, 222, 116, 255)
    STICKY_BG = (251, 240, 166, 252)   # #FBF0A6 pastel matte yellow sticky note
    TAPE_BG = (231, 211, 122, 218)     # #E7D37A warm translucent washi tape

    subj_x = subj_nx * sw
    subj_y = subj_ny * sh

    # ------------------------------------------------------------------
    # ROLE 1: P1 COVER — 1:1 match to ref_p1_zoom.png
    #   Tilted (-4.5 deg) bouncy plump white HanziPen Bold + crisp charcoal outline (NO muddy drop shadow!)
    #   + Same-angle (-4.5 deg) feathered dry-brush yellow ribbon + clean dark HanziPen Bold subline
    #   + 3 clean crisp yellow rays top-right + slender yellow curved arrow on left + 3 small yellow rays bottom-right
    # ------------------------------------------------------------------
    if role == "cover":
        main_txt = h_text or "真实实拍上手"
        tilt_deg = 4.6  # PIL CCW positive = visual tilt UP to the right (exact match to ref_p1!)
        max_hw = int(sw * 0.72)
        h_size = max(52 * sc, int(sw * 0.140))
        h_font = None
        while h_size >= 28 * sc:
            f, _ = load_font(SCRAPBOOK_HEADLINE_FONTS, h_size, sample_text=main_txt, prefer_bold=True)
            tw_test, _ = _measure_spaced_line(main_txt, f, letter_space=int(h_size * 0.04))
            if tw_test <= max_hw:
                h_font = f
                break
            h_size = int(h_size * 0.92)
        if h_font is None:
            h_font, _ = load_font(SCRAPBOOK_HEADLINE_FONTS, 28 * sc, sample_text=main_txt, prefer_bold=True)

        l_sp = max(2, int(h_size * 0.04))
        stroke_w = max(7 * sc, int(round(h_size * 0.102)))
        inner_b = max(2, int(round(h_size * 0.020)))
        hw, hh = _measure_spaced_line(main_txt, h_font, letter_space=l_sp, stroke_width=stroke_w)

        hl_pad = int(h_size * 0.45)
        hl_fg = Image.new("RGBA", (hw + hl_pad * 2, hh + hl_pad * 2), (0, 0, 0, 0))
        _draw_spaced_line(
            ImageDraw.Draw(hl_fg),
            hl_pad,
            hl_pad,
            main_txt,
            h_font,
            CREAM_WHITE,
            letter_space=l_sp,
            stroke_width=stroke_w,
            stroke_fill=INK,
            inner_bold=inner_b,
            bounce=True,
        )
        hl_rot = hl_fg.rotate(tilt_deg, resample=Image.Resampling.BICUBIC, expand=True)

        hx0 = max(int(sw * 0.04), min(sw - hl_rot.size[0] - int(sw * 0.13), int((sw - hl_rot.size[0]) * 0.42)))
        hy0 = int(sh * 0.042)
        ov.alpha_composite(hl_rot, (hx0, hy0))

        # 3 crisp bright butter-yellow strokes at top-right of headline (NO shadow!)
        ray_x = min(sw - int(sw * 0.10), hx0 + hl_rot.size[0] - int(h_size * 0.30))
        ray_y = hy0 + int(hl_rot.size[1] * 0.28)
        _draw_ray_doodles(od, ray_x, ray_y, -8, int(sw * 0.046), YELLOW_RAY, max(9, int(sw * 0.0085)))

        banner_bottom_y = hy0 + hl_rot.size[1] - int(h_size * 0.26)
        banner_left_x = int(sw * 0.16)

        # Feathered dry-brush yellow ribbon tilted at SAME angle as headline (-4.6 deg)
        if s_text:
            s_size = max(18 * sc, int(sw * 0.044))
            max_sw = int(sw * 0.68)
            s_font = None
            while s_size >= 14 * sc:
                sf, _ = load_font(SCRAPBOOK_HAND_FONTS, s_size, sample_text=s_text, prefer_bold=True)
                stw_t, _ = _measure_spaced_line(s_text, sf, letter_space=max(1, int(s_size * 0.03)))
                if stw_t <= max_sw:
                    s_font = sf
                    break
                s_size = int(s_size * 0.92)
            if s_font is None:
                s_font, _ = load_font(SCRAPBOOK_HAND_FONTS, 14 * sc, sample_text=s_text, prefer_bold=True)
            s_sp = max(1, int(s_size * 0.03))
            stw, sth = _measure_spaced_line(s_text, s_font, letter_space=s_sp)
            px, py = int(s_size * 0.56), int(s_size * 0.30)
            pw, ph = stw + px * 2, sth + py * 2
            bx0 = int((sw - pw) * 0.49)
            by0 = banner_bottom_y
            _draw_dry_brush_ribbon(ov, bx0, by0, bx0 + pw, by0 + ph, fill=YELLOW, tilt_deg=tilt_deg, seed=1.4)
            st_pad = int(ph * 0.85)
            st_layer = Image.new("RGBA", (pw + st_pad * 2, ph + st_pad * 2), (0, 0, 0, 0))
            _draw_spaced_line(ImageDraw.Draw(st_layer), st_pad + px, st_pad + py, s_text, s_font, INK, letter_space=s_sp)
            st_layer = st_layer.rotate(tilt_deg, resample=Image.Resampling.BICUBIC, expand=False)
            ov.alpha_composite(st_layer, (bx0 - st_pad, by0 - st_pad))
            banner_left_x = bx0
            banner_bottom_y = by0 + ph

        # Slender crisp yellow curved arrow sweeping down-right from left of yellow brush ribbon
        arr_start = (max(int(sw * 0.11), banner_left_x - int(sw * 0.045)), banner_bottom_y - int(sh * 0.015))
        arr_ctrl = (max(int(sw * 0.075), banner_left_x - int(sw * 0.065)), banner_bottom_y + int(sh * 0.078))
        arr_end = (min(int(sw * 0.36), banner_left_x + int(sw * 0.075)), min(int(sh * 0.44), banner_bottom_y + int(sh * 0.095)))
        _draw_bezier_arrow(od, arr_start, arr_ctrl, arr_end, YELLOW_RAY, max(4, int(sw * 0.0042)), head_len=int(sw * 0.024))

        # 3 small clean yellow rays in lower-right whitespace
        _draw_ray_doodles(od, int(sw * 0.84), int(sh * 0.72), 18, int(sw * 0.036), YELLOW_RAY, max(7, int(sw * 0.0068)))

        # RedCrow-style bottom-right hand-drawn speech bubble with 2 ☑ selling-point checks
        cover_checks = [str(c).strip()[:8] for c in (callouts if isinstance(callouts, list) else []) if str(c).strip()][:2]
        if len(cover_checks) >= 2:
            ck_size = max(14 * sc, int(sw * 0.030))
            ck_font, _ = load_font(SCRAPBOOK_HAND_FONTS, ck_size, sample_text="".join(cover_checks), prefer_bold=True)
            ck_sp = max(1, int(ck_size * 0.03))
            ck_lines = [f"☑ {c}" for c in cover_checks]
            ck_lgap = int(ck_size * 0.42)
            ck_tw, ck_th = _measure_text_block(ck_lines, ck_font, ck_lgap, letter_space=ck_sp)
            cb_px, cb_py = int(ck_size * 0.72), int(ck_size * 0.50)
            cb_w, cb_h = ck_tw + cb_px * 2, ck_th + cb_py * 2
            cb_x0 = sw - cb_w - int(sw * 0.055)
            cb_y0 = int(sh * 0.56)
            # Soft translucent white oval speech bubble with clean white border
            od.rounded_rectangle(
                [cb_x0, cb_y0, cb_x0 + cb_w, cb_y0 + cb_h],
                radius=int(cb_h * 0.46),
                fill=(255, 255, 255, 212),
                outline=(255, 255, 255, 250),
                width=max(4, int(sw * 0.0045)),
            )
            # Little speech bubble tail at bottom-right
            tail_x = cb_x0 + int(cb_w * 0.58)
            tail_y = cb_y0 + cb_h - 2
            od.polygon(
                [(tail_x, tail_y), (tail_x + int(ck_size * 0.6), tail_y), (tail_x + int(ck_size * 0.2), tail_y + int(ck_size * 0.65))],
                fill=(255, 255, 255, 224),
            )
            cy_cur = cb_y0 + cb_py
            for ck_ln in ck_lines:
                _draw_spaced_line(od, cb_x0 + cb_px, cy_cur, ck_ln, ck_font, INK, letter_space=ck_sp)
                _, lh_ck = _measure_spaced_line(ck_ln, ck_font, letter_space=ck_sp)
                cy_cur += lh_ck + ck_lgap
            # Yellow highlight rays right above bubble
            _draw_ray_doodles(od, cb_x0 + int(cb_w * 0.22), cb_y0 - int(ck_size * 0.55), -110, int(sw * 0.028), YELLOW_RAY, max(6, int(sw * 0.0055)))

    # ------------------------------------------------------------------
    # ROLE 2: STEPPED CREAM STICKER + CURLY PIG-TAIL ARROW — 1:1 match to ref_p2_zoom.png
    # ------------------------------------------------------------------
    elif role == "cloud_callout":
        note_txt = h_text or s_text or "真机实拍质感拉满"
        c_size = max(18 * sc, int(sw * 0.038))
        c_font, _ = load_font(SCRAPBOOK_HAND_FONTS, c_size, sample_text=note_txt, prefer_bold=True)
        max_cw = int(sw * 0.48)
        lines = _wrap_cn_lines(note_txt, c_font, max_cw, max_lines=2)
        c_sp = max(1, int(c_size * 0.03))
        lgap = int(c_size * 0.36)
        tw, th = _measure_text_block(lines, c_font, lgap, letter_space=c_sp)
        pad_x = int(c_size * 0.68)
        pad_y = int(c_size * 0.40)
        bw, bh = tw + pad_x * 2, th + pad_y * 2

        use_right = zones["top_right"]["score"] <= zones["top_left"]["score"] * 1.14
        bx0 = (sw - bw - int(sw * 0.07)) if use_right else int(sw * 0.07)
        by0 = int(sh * 0.105)

        _draw_stepped_pill_sticker(
            ov, bx0, by0, lines, c_font, lgap, pad_x, pad_y,
            fill=CREAM_P2, align="center", tilt_deg=1.6, letter_space=c_sp,
        )

        # 3 crisp yellow rays at outer top corner + signature curly S-arc with mid-loop (no arrowhead)!
        if use_right:
            _draw_ray_doodles(od, bx0 + bw - int(sw * 0.015), by0 + int(bh * 0.05), -40, int(sw * 0.032), YELLOW_RAY, max(7, int(sw * 0.0068)))
            p_start = (bx0 + bw * 0.72, by0 + bh + int(sh * 0.012))
            p_end = (bx0 + bw * 0.42, by0 + bh + int(sh * 0.145))
            _draw_curly_tail_arrow(od, p_start, p_end, int(sw * 0.020), (252, 240, 190, 250), max(8, int(sw * 0.0060)), curl_dir=-1.0, has_head=False, canvas_layer=ov)
        else:
            _draw_ray_doodles(od, bx0 + int(sw * 0.015), by0 + int(bh * 0.05), -140, int(sw * 0.032), YELLOW_RAY, max(7, int(sw * 0.0068)))
            p_start = (bx0 + bw * 0.28, by0 + bh + int(sh * 0.012))
            p_end = (bx0 + bw * 0.58, by0 + bh + int(sh * 0.145))
            _draw_curly_tail_arrow(od, p_start, p_end, int(sw * 0.020), (252, 240, 190, 250), max(8, int(sw * 0.0060)), curl_dir=1.0, has_head=False, canvas_layer=ov)

    # ------------------------------------------------------------------
    # ROLE 3: MARGIN NOTE — 1:1 match to ref_p3_zoom.png
    #   Ultra-soft invisible-edge white radial airbrush mist + crisp tilted dark HanziPen Bold
    #   + butter-yellow horizontal underline under last line + slender black curved arrow + cute uneven black heart ♡
    # ------------------------------------------------------------------
    elif role == "margin_note":
        note_txt = h_text or s_text or "细节做工很耐看"
        use_right = zones["mid_right"]["score"] <= zones["mid_left"]["score"] * 1.18

        m_size = max(17 * sc, int(sw * 0.038))
        m_font, _ = load_font(SCRAPBOOK_HAND_FONTS, m_size, sample_text=note_txt, prefer_bold=True)
        max_mw = int(sw * 0.34)
        lines = _wrap_cn_lines(note_txt, m_font, max_mw, max_lines=3)
        m_sp = max(1, int(m_size * 0.03))
        lgap = int(m_size * 0.42)
        tw, th = _measure_text_block(lines, m_font, lgap, letter_space=m_sp)

        mx0 = (sw - tw - int(sw * 0.065)) if use_right else int(sw * 0.065)
        my0 = int(sh * 0.40)

        # Warm milky-white wide-brush wash anchored to outer edge: soft translucent brush edge facing subject,
        # rich milky-white to the edge so dark text, yellow highlighter & heart stay crystal clear!
        _draw_soft_airbrush_mist(
            ov,
            mx0 + tw * 0.50,
            my0 + th * 0.54,
            rx=max(tw * 0.62, sw * 0.17),
            ry=max(th * 0.76, sh * 0.105),
            alpha=238,
            edge_side="right" if use_right else "left",
        )

        # Crisp dark hand-lettered text tilted gently (-1.8 deg) + butter-yellow highlighter underline under last line
        pad_t = int(m_size * 0.85)
        t_layer = Image.new("RGBA", (tw + pad_t * 2, th + pad_t * 2), (0, 0, 0, 0))
        td = ImageDraw.Draw(t_layer)
        # Butter-yellow tapered translucent dry-brush highlighter underline under last line (exact match to ref_p3_zoom!)
        last_w, _ = _measure_spaced_line(lines[-1], m_font, letter_space=m_sp) if lines else (tw, m_size)
        ul_y = pad_t + th + int(m_size * 0.28)
        _draw_hand_underline_stroke(td, pad_t - int(m_size * 0.08), ul_y, pad_t + last_w + int(m_size * 0.28), ul_y - int(m_size * 0.12), (252, 198, 66, 196), max(16, int(m_size * 0.44)), canvas_layer=t_layer)
        _draw_text_block(td, pad_t, pad_t, lines, m_font, INK, lgap, align="left", letter_space=m_sp)
        t_layer = t_layer.rotate(1.8 if use_right else -1.8, resample=Image.Resampling.BICUBIC, expand=True)
        ov.alpha_composite(t_layer, (max(8, mx0 - pad_t), my0 - pad_t))

        # Cute slightly tilted black outline heart ♡ neatly to the bottom-right of line 3
        heart_x = min(sw - int(sw * 0.045), mx0 + last_w + int(m_size * 1.15))
        heart_y = my0 + th + int(m_size * 0.05)
        _draw_hand_heart(od, heart_x, heart_y, int(sw * 0.036), INK, max(4, int(sw * 0.0038)), tilt_rad=-0.10, canvas_layer=ov)

        # Slender crisp black curved arrow right to the left of line 1 pointing into the product
        if use_right:
            p0 = (mx0 - int(sw * 0.015), my0 + int(m_size * 0.32))
            p1 = (mx0 - int(sw * 0.085), my0 - int(sh * 0.015))
            p2 = (max(int(sw * 0.44), mx0 - int(sw * 0.135)), my0 + int(sh * 0.040))
            _draw_ray_doodles(od, int(sw * 0.14), int(sh * 0.21), -128, int(sw * 0.036), YELLOW_RAY, max(8, int(sw * 0.0076)))
        else:
            p0 = (mx0 + tw + int(sw * 0.015), my0 + int(m_size * 0.32))
            p1 = (mx0 + tw + int(sw * 0.085), my0 - int(sh * 0.015))
            p2 = (min(int(sw * 0.56), mx0 + tw + int(sw * 0.135)), my0 + int(sh * 0.040))
            _draw_ray_doodles(od, int(sw * 0.86), int(sh * 0.21), -52, int(sw * 0.036), YELLOW_RAY, max(8, int(sw * 0.0076)))
        _draw_bezier_arrow(od, p0, p1, p2, INK, max(4, int(sw * 0.0036)), head_len=int(sw * 0.019))

    # ------------------------------------------------------------------
    # ROLE 4: STEPPED WHITE STICKER — 1:1 match to ref_p4_zoom.png
    # ------------------------------------------------------------------
    elif role == "frosted_tag":
        note_txt = h_text or s_text or "边角细节很扎实"
        f_size = max(17 * sc, int(sw * 0.036))
        f_font, _ = load_font(SCRAPBOOK_HAND_FONTS, f_size, sample_text=note_txt, prefer_bold=True)
        max_fw = int(sw * 0.46)
        lines = _wrap_cn_lines(note_txt, f_font, max_fw, max_lines=2)
        f_sp = max(1, int(f_size * 0.03))
        lgap = int(f_size * 0.34)
        tw, th = _measure_text_block(lines, f_font, lgap, letter_space=f_sp)
        px, py = int(f_size * 0.56), int(f_size * 0.36)
        bw, bh = tw + px * 2, th + py * 2

        use_left = zones["bot_left"]["score"] <= zones["bot_right"]["score"] * 1.15
        bx0 = int(sw * 0.055) if use_left else (sw - bw - int(sw * 0.055))
        by0 = sh - bh - int(sh * 0.105)

        _draw_stepped_pill_sticker(
            ov, bx0, by0, lines, f_font, lgap, px, py,
            fill=WHITE_P4, align="left", tilt_deg=1.4, letter_space=f_sp,
        )

        # Clean slender white curved pointer arc + 3 crisp butter-yellow dashes right beside it
        if use_left:
            p0 = (bx0 + bw * 0.68, by0 - int(sh * 0.004))
            p1 = (bx0 + bw * 0.72, by0 - int(sh * 0.062))
            p2 = (min(int(sw * 0.58), bx0 + bw + int(sw * 0.045)), by0 - int(sh * 0.072))
            _draw_ray_doodles(od, p1[0] - int(sw * 0.015), p1[1] - int(sh * 0.012), -118, int(sw * 0.032), YELLOW_RAY, max(7, int(sw * 0.0070)))
        else:
            p0 = (bx0 + bw * 0.32, by0 - int(sh * 0.004))
            p1 = (bx0 + bw * 0.28, by0 - int(sh * 0.062))
            p2 = (max(int(sw * 0.42), bx0 - int(sw * 0.045)), by0 - int(sh * 0.072))
            _draw_ray_doodles(od, p1[0] + int(sw * 0.015), p1[1] - int(sh * 0.012), -62, int(sw * 0.032), YELLOW_RAY, max(7, int(sw * 0.0070)))
        _draw_bezier_arrow(od, p0, p1, p2, CREAM_WHITE, max(4, int(sw * 0.0040)), has_head=False, canvas_layer=ov)

    # ------------------------------------------------------------------
    # ROLE 5: DUAL HIGHLIGHT — 1:1 match to ref_p5_zoom.png
    #   Tilted (-5.5 deg) white HanziPen Bold with delicate charcoal outline + indented line 2
    #   + single graceful yellow arched underline under last line + 3 tiny yellow rays top-left
    #   + 2 feathered dry-brush yellow tags with slender curved arrows
    # ------------------------------------------------------------------
    elif role == "dual_highlight":
        main_txt = h_text or "一壳两用，颜值手感都在线"
        dh_size = max(24 * sc, int(sw * 0.058))
        dh_font, _ = load_font(SCRAPBOOK_HEADLINE_FONTS, dh_size, sample_text=main_txt, prefer_bold=True)
        lines = _wrap_cn_lines(main_txt, dh_font, int(sw * 0.56), max_lines=3)
        d_sp = max(2, int(dh_size * 0.03))
        lgap = int(dh_size * 0.28)
        st_w = max(4 * sc, int(dh_size * 0.082))
        indents = [0, int(dh_size * 0.95), int(dh_size * 0.20)]
        tw, th = _measure_text_block(lines, dh_font, lgap, stroke_width=st_w, letter_space=d_sp)

        pad_d = int(dh_size * 0.75)
        dl_sh = Image.new("RGBA", (tw + int(dh_size * 1.4) + pad_d * 2, th + pad_d * 2), (0, 0, 0, 0))
        _draw_text_block(ImageDraw.Draw(dl_sh), pad_d + 2 * sc, pad_d + 4 * sc, lines, dh_font, (40, 32, 26, 72), lgap, align="left", stroke_width=st_w, stroke_fill=(40, 32, 26, 72), letter_space=d_sp, indents=indents)
        dl_sh = dl_sh.filter(ImageFilter.GaussianBlur(radius=4 * sc))
        dl = Image.new("RGBA", dl_sh.size, (0, 0, 0, 0))
        dld = ImageDraw.Draw(dl)
        _draw_text_block(dld, pad_d, pad_d, lines, dh_font, CREAM_WHITE, lgap, align="left", stroke_width=st_w, stroke_fill=(52, 44, 38, 250), inner_bold=max(1, int(dh_size * 0.015)), letter_space=d_sp, indents=indents)
        last_w, _ = _measure_spaced_line(lines[-1], dh_font, letter_space=d_sp, stroke_width=st_w) if lines else (tw, dh_size)
        last_ind = indents[min(len(lines) - 1, len(indents) - 1)]
        # Cute outline heart ♡ after last line
        _draw_hand_heart(dld, pad_d + last_ind + last_w + int(dh_size * 0.58), pad_d + th - int(dh_size * 0.42), int(dh_size * 0.64), CREAM_WHITE, max(4, sc * 2), halo_color=(52, 44, 38, 245), canvas_layer=dl)
        # Single tapered translucent butter-yellow dry-brush highlighter underline right beneath the last line!
        ul_y = pad_d + th + int(dh_size * 0.28)
        _draw_hand_underline_stroke(dld, pad_d + last_ind - int(dh_size * 0.12), ul_y, pad_d + last_ind + last_w + int(dh_size * 0.22), ul_y - int(dh_size * 0.12), (252, 198, 66, 205), max(16, int(dh_size * 0.30)), canvas_layer=dl)
        dl = Image.alpha_composite(dl_sh, dl).rotate(5.5, resample=Image.Resampling.BICUBIC, expand=True)
        ov.alpha_composite(dl, (int(sw * 0.035), int(sh * 0.042)))

        # 3 tiny crisp yellow rays at top-left above line 1
        _draw_ray_doodles(od, int(sw * 0.105), int(sh * 0.095), -130, int(sw * 0.032), YELLOW_RAY, max(6, int(sw * 0.0062)))

        # 2 feathered dry-brush yellow highlighter step tags
        pill_list = []
        if isinstance(callouts, list):
            pill_list = [str(c).strip() for c in callouts if str(c).strip()][:2]
        if len(pill_list) < 2 and s_text:
            pill_list.extend(_split_scrapbook_phrases(s_text, limit=2))
        if len(pill_list) < 2:
            phrases = _split_scrapbook_phrases(main_txt, limit=3)
            for ph in phrases:
                short_ph = ph[:6]
                if short_ph and short_ph not in pill_list:
                    pill_list.append(short_ph)
        while len(pill_list) < 2:
            pill_list.append("细节加分" if len(pill_list) == 0 else "手感轻薄")
        tag1, tag2 = f"❶ {pill_list[0][:7]}", f"❷ {pill_list[1][:7]}"

        p_size = max(16 * sc, int(sw * 0.035))
        p_font, _ = load_font(SCRAPBOOK_HAND_FONTS, p_size, sample_text=tag1 + tag2, prefer_bold=True)
        p_sp = max(1, int(p_size * 0.03))

        # Tag 1: upper-right tilted dry-brush yellow tag + curved yellow arrow
        tw1, th1 = _measure_spaced_line(tag1, p_font, letter_space=p_sp)
        pw1, ph1 = tw1 + int(p_size * 0.95), th1 + int(p_size * 0.56)
        px1 = sw - pw1 - int(sw * 0.095)
        py1 = int(sh * 0.265)
        _draw_dry_brush_ribbon(ov, px1, py1, px1 + pw1, py1 + ph1, fill=YELLOW, tilt_deg=2.8, seed=5.1)
        t1_pad = int(ph1 * 0.85)
        t1_l = Image.new("RGBA", (pw1 + t1_pad * 2, ph1 + t1_pad * 2), (0, 0, 0, 0))
        _draw_spaced_line(ImageDraw.Draw(t1_l), t1_pad + int(p_size * 0.48), t1_pad + int(p_size * 0.28), tag1, p_font, INK, letter_space=p_sp)
        t1_l = t1_l.rotate(2.8, resample=Image.Resampling.BICUBIC, expand=False)
        ov.alpha_composite(t1_l, (px1 - t1_pad, py1 - t1_pad))
        _draw_bezier_arrow(
            od,
            (px1 + pw1 * 0.50, py1 + ph1 + int(sh * 0.008)),
            (px1 + pw1 * 0.42, py1 + ph1 + int(sh * 0.062)),
            (px1 + pw1 * 0.16, py1 + ph1 + int(sh * 0.088)),
            YELLOW_RAY,
            max(4, int(sw * 0.0040)),
            head_len=int(sw * 0.022),
            canvas_layer=ov,
        )

        # Tag 2: lower-left tilted dry-brush yellow tag + curved yellow arrow
        tw2, th2 = _measure_spaced_line(tag2, p_font, letter_space=p_sp)
        pw2, ph2 = tw2 + int(p_size * 0.95), th2 + int(p_size * 0.56)
        px2 = int(sw * 0.065)
        py2 = int(sh * 0.745)
        _draw_dry_brush_ribbon(ov, px2, py2, px2 + pw2, py2 + ph2, fill=YELLOW, tilt_deg=3.2, seed=5.8)
        t2_pad = int(ph2 * 0.85)
        t2_l = Image.new("RGBA", (pw2 + t2_pad * 2, ph2 + t2_pad * 2), (0, 0, 0, 0))
        _draw_spaced_line(ImageDraw.Draw(t2_l), t2_pad + int(p_size * 0.48), t2_pad + int(p_size * 0.28), tag2, p_font, INK, letter_space=p_sp)
        t2_l = t2_l.rotate(3.2, resample=Image.Resampling.BICUBIC, expand=False)
        ov.alpha_composite(t2_l, (px2 - t2_pad, py2 - t2_pad))
        _draw_bezier_arrow(
            od,
            (px2 + pw2 * 0.65, py2 - int(sh * 0.008)),
            (px2 + pw2 * 0.76, py2 - int(sh * 0.055)),
            (px2 + pw2 + int(sw * 0.045), py2 - int(sh * 0.075)),
            YELLOW_RAY,
            max(4, int(sw * 0.0040)),
            head_len=int(sw * 0.022),
            canvas_layer=ov,
        )

    # ------------------------------------------------------------------
    # ROLE 6: SUMMARY — 1:1 match to ref_p6_zoom.png
    #   Top-right pastel yellow sticky note w/ straight gold washi tape + bottom rule + ✓ + ♡
    #   + Bottom-left organic S-curve cream sticker w/ yellow wavy squiggle ~~~~~ + cute 😊 emoji + 3 tiny yellow rays on top
    #   + Crisp tapered white rays top-left + chubby white ♡ with 3 ticks + curly loop arrow mid-right
    # ------------------------------------------------------------------
    else:
        items = []
        if isinstance(summary_items, list):
            items = [str(x).strip() for x in summary_items if str(x).strip()][:3]
        if len(items) < 2 and s_text:
            items.extend(_split_scrapbook_phrases(s_text, limit=3))
        if len(items) < 2:
            items = ["颜值耐看", "手感轻薄", "闭眼入款"]
        items = [it.rstrip("✓✔ ").strip()[:7] for it in items[:3]]

        sn_size = max(17 * sc, int(sw * 0.036))
        sn_font, _ = load_font(SCRAPBOOK_HAND_FONTS, sn_size, sample_text="".join(items), prefer_bold=True)
        sn_sp = max(1, int(sn_size * 0.03))
        lgap = int(sn_size * 0.56)
        ltw, lth = _measure_text_block(items, sn_font, lgap, letter_space=sn_sp)
        chk_sz = int(sn_size * 0.72)
        chk_gap = int(sn_size * 0.46)
        row_total_w = ltw + chk_gap + chk_sz

        card_w = max(int(sw * 0.30), row_total_w + int(sn_size * 1.40))
        card_h = max(int(sw * 0.30), lth + int(sn_size * 2.45))
        tape_w = int(card_w * 0.21)
        tape_h = int(card_h * 0.23)
        pad_c = int(sn_size * 1.05)

        note_w = card_w + pad_c * 2
        note_h = card_h + pad_c * 2
        note_sh = Image.new("RGBA", (note_w, note_h), (0, 0, 0, 0))
        note_fg = Image.new("RGBA", (note_w, note_h), (0, 0, 0, 0))

        cx0, cy0 = pad_c, pad_c + int(tape_h * 0.30)
        cx1, cy1 = cx0 + card_w, cy0 + card_h

        ImageDraw.Draw(note_sh).rectangle((cx0 + 4 * sc, cy0 + 8 * sc, cx1 + 4 * sc, cy1 + 8 * sc), fill=(28, 18, 10, 62))
        note_sh = note_sh.filter(ImageFilter.GaussianBlur(radius=7 * sc))

        nd = ImageDraw.Draw(note_fg)
        nd.rectangle((cx0, cy0, cx1, cy1), fill=STICKY_BG)

        tx_start = cx0 + int((card_w - row_total_w) * 0.48)
        cur_y = cy0 + int(sn_size * 1.02)
        for it in items:
            _, th_i = _measure_spaced_line(it, sn_font, letter_space=sn_sp)
            _draw_spaced_line(nd, tx_start, cur_y, it, sn_font, INK, letter_space=sn_sp)
            chk_cx = tx_start + ltw + chk_gap + chk_sz * 0.40
            chk_cy = cur_y + th_i * 0.50
            _draw_hand_checkmark(nd, chk_cx, chk_cy, chk_sz, INK, max(3, int(sn_size * 0.082)))
            cur_y += th_i + lgap

        # Delicate hand-drawn heart ♡ + thin horizontal hand-drawn rule at bottom of sticky note (exact ref_p6!)
        _draw_hand_heart(nd, cx1 - int(sn_size * 1.15), cy1 - int(sn_size * 0.72), int(sn_size * 0.85), INK, max(3, int(sc * 1.8)), tilt_rad=-0.05, canvas_layer=note_fg)
        _draw_round_polyline(nd, [(cx0 + int(card_w * 0.14), cy1 - int(sn_size * 0.24)), (cx1 - int(card_w * 0.12), cy1 - int(sn_size * 0.20))], INK, max(2, int(sc * 1.3)))

        # Straight overlapping translucent warm-gold washi tape strip
        tape_x0 = int((cx0 + cx1) / 2.0 - tape_w / 2.0)
        tape_y0 = cy0 - int(tape_h * 0.46)
        tape_layer = Image.new("RGBA", (note_w, note_h), (0, 0, 0, 0))
        ImageDraw.Draw(tape_layer).rectangle((tape_x0, tape_y0, tape_x0 + tape_w, tape_y0 + tape_h), fill=TAPE_BG)
        note_fg = Image.alpha_composite(note_fg, tape_layer)

        sticky_comp = Image.alpha_composite(note_sh, note_fg).rotate(1.6, resample=Image.Resampling.BICUBIC, expand=True)
        ov.alpha_composite(sticky_comp, (sw - sticky_comp.size[0] - int(sw * 0.025), int(sh * 0.028)))

        # 2) Bottom-left S-curve organic cream sticker + wavy yellow squiggle + cute 😊 emoji + 3 tiny yellow rays above!
        takeaway = h_text or "日常通勤直接套上，\n颜值党可以随手一试"
        # Strip trailing ~ or emoji text so our crisp 2x vector 😊 emoji ends line 2 cleanly
        takeaway_clean = takeaway.rstrip("～~😊🙂😄✨ ")
        b_size = max(17 * sc, int(sw * 0.038))
        b_font, _ = load_font(SCRAPBOOK_HAND_FONTS, b_size, sample_text=takeaway_clean, prefer_bold=True)
        b_sp = max(1, int(b_size * 0.03))
        b_lines = _wrap_cn_lines(takeaway_clean, b_font, int(sw * 0.46), max_lines=2)
        blgap = int(b_size * 0.42)
        bpx, bpy = int(b_size * 0.85), int(b_size * 0.56)
        emoji_sz = int(b_size * 1.05)

        bx0 = int(sw * 0.048)
        est_bh = (b_size * len(b_lines)) + blgap * max(0, len(b_lines) - 1) + bpy * 2 + int(blgap * 0.7)
        by0 = sh - est_bh - int(sh * 0.088)
        bbw, _ = _draw_s_curve_summary_sticker(
            ov, bx0, by0, b_lines, b_font, blgap, bpx, bpy,
            fill=CREAM_P6, tilt_deg=4.2, letter_space=b_sp, emoji_size=emoji_sz,
        )
        # 3 tiny yellow rays above top-center of S-curve sticker (exact match to ref_p6!)
        _draw_ray_doodles(od, bx0 + bbw * 0.48, by0 - int(sh * 0.008), -92, int(sw * 0.028), YELLOW_RAY, max(5, int(sw * 0.0052)))

        # 3) Clean crisp white doodles: tapered exclamation rays top-left, unclosed lopsided white heart + 3 right dashes + loop up-right V arrow mid-right
        _draw_ray_doodles(od, int(sw * 0.25), int(sh * 0.23), -136, int(sw * 0.042), CREAM_WHITE, max(9, int(sw * 0.0086)), tapered=True)
        _draw_hand_heart(od, int(sw * 0.835), int(sh * 0.555), int(sw * 0.068), CREAM_WHITE, max(6, int(sw * 0.0054)), tilt_rad=0.0, canvas_layer=ov, with_side_ticks=True)
        _draw_curly_tail_arrow(od, (int(sw * 0.73), int(sh * 0.735)), (int(sw * 0.865), int(sh * 0.625)), int(sw * 0.017), CREAM_WHITE, max(6, int(sw * 0.0058)), curl_dir=1.0, has_head=True, head_len=int(sw * 0.022), canvas_layer=ov)

    # Downsample 2x supersampled overlay to exact image dimensions & alpha composite
    ov_final = ov.resize((w, h), Image.Resampling.LANCZOS)
    canvas = work_img.copy()
    canvas.alpha_composite(ov_final, (0, 0))
    return canvas, role


def compose_cover(cfg):
    base_path = str(cfg.get("baseImagePath") or "").strip()
    output_path = str(cfg.get("outputPath") or "").strip()
    headline = str(cfg.get("headline") or "").strip()
    subline = str(cfg.get("subline") or "").strip()
    aspect_ratio = str(cfg.get("aspectRatio") or "").strip()
    strip_corner_wm = bool(cfg.get("stripCornerWatermark", False))
    tier_rows = cfg.get("tierRows") or None
    pain_image_path = str(cfg.get("painImagePath") or "").strip()
    slide_index = int(cfg.get("slideIndex") or 0)
    total_slides = int(cfg.get("totalSlides") or 1)
    slide_role = str(cfg.get("slideRole") or "").strip()
    summary_items = cfg.get("summaryItems") or None
    callouts = cfg.get("callouts") or None
    cover_style = str(cfg.get("coverStyle") or "xhs_note").strip().lower()
    if cover_style not in ("xhs_note", "douyin_punch", "douyin_pill", "tier_list", "scrapbook", "clean"):
        cover_style = "xhs_note"

    if not base_path or not os.path.isfile(base_path):
        raise RuntimeError(f"底图不存在：{base_path}")
    if not output_path:
        raise RuntimeError("未指定输出路径 outputPath")

    orig = Image.open(base_path).convert("RGBA")
    orig_w, orig_h = orig.size
    trimmed_watermark = False

    # 0-credit '从夯到拉' 5-tier ranking chart cover (1080x1440 3:4)
    if cover_style == "tier_list":
        canvas = render_tier_list_cover(orig, headline, subline, tier_rows=tier_rows, pain_image_path=pain_image_path)
        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        save_image(canvas, output_path)
        return {
            "ok": True,
            "mode": "local_pixel_overlay",
            "coverStyle": "tier_list",
            "strategy": "douyin_tier_list",
            "trimmedWatermark": False,
            "width": canvas.size[0],
            "height": canvas.size[1],
            "outputPath": output_path,
        }

    # Auto-trim bottom 5.5% corner watermark strip (e.g. Xiaohongshu bottom-right logo) on natural portrait photos
    if strip_corner_wm and orig_h >= int(orig_w * 1.15):
        top_probe = analyze_top_region(orig)
        if not top_probe["is_ui_screenshot"]:
            crop_h = max(1, int(round(orig_h * 0.945)))
            orig = orig.crop((0, 0, orig_w, crop_h))
            orig_w, orig_h = orig.size
            trimmed_watermark = True

    # 0-credit cohesive scrapbook full-set layout ('手账整套样式')
    if cover_style == "scrapbook":
        canvas, used_role = render_scrapbook_slide(
            orig,
            headline=headline,
            subline=subline,
            slide_index=slide_index,
            total_slides=total_slides,
            slide_role=slide_role,
            summary_items=summary_items,
            callouts=callouts,
            aspect_ratio=aspect_ratio,
        )
        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        save_image(canvas, output_path)
        return {
            "ok": True,
            "mode": "local_pixel_overlay",
            "coverStyle": "scrapbook",
            "strategy": f"scrapbook_{used_role}",
            "slideRole": used_role,
            "trimmedWatermark": trimmed_watermark,
            "width": canvas.size[0],
            "height": canvas.size[1],
            "outputPath": output_path,
        }

    # If no text at all or explicit clean mode, save untouched (or watermark-trimmed) fresh bytes
    if cover_style == "clean" or (not headline and not subline):
        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        save_image(orig, output_path)
        return {
            "ok": True,
            "mode": "local_pixel_overlay",
            "coverStyle": cover_style,
            "strategy": "trim_watermark_passthrough" if trimmed_watermark else "passthrough",
            "trimmedWatermark": trimmed_watermark,
            "width": orig_w,
            "height": orig_h,
            "outputPath": output_path,
        }

    # Ensure crisp typography even on small screenshots by upscaling ONLY if very small (< 720px wide)
    work_img = orig
    if orig_w < 720:
        scale_up = 900.0 / orig_w
        work_img = orig.resize((900, int(round(orig_h * scale_up))), Image.Resampling.LANCZOS)
    w, h = work_img.size

    if cover_style == "douyin_punch":
        punch_layer = render_douyin_punch_layer(w, headline, subline)
        _, ph = punch_layer.size
        canvas = work_img.copy()
        y_pos = max(int(h * 0.14), int(h * 0.46) - ph // 2)
        canvas.alpha_composite(punch_layer, (0, min(max(0, y_pos), max(0, h - ph))))
        strategy = "douyin_center_punch"
    elif cover_style == "douyin_pill":
        pill_layer = render_douyin_pill_layer(w, headline, subline)
        _, ph = pill_layer.size
        canvas = work_img.copy()
        y_pos = int(h * 0.055)
        canvas.alpha_composite(pill_layer, (0, min(max(0, y_pos), max(0, h - ph))))
        strategy = "douyin_red_pill"
    else:
        top_info = analyze_top_region(work_img)
        badge_layer = render_xingtu_badge_layer(w, headline, subline, is_light_bg=top_info["is_light_top"])
        bw, bh = badge_layer.size

        target_ar = parse_aspect_ratio(aspect_ratio)
        cur_ar = w / float(max(1, h))
        needs_tall_pad = (target_ar is not None) and (cur_ar > target_ar * 1.12)

        if top_info["is_ui_screenshot"]:
            header_h = bh + int(w * 0.015)
            bg_rgba = (*top_info["edge_mean"], 255)
            canvas = Image.new("RGBA", (w, header_h + h), bg_rgba)
            canvas.paste(work_img, (0, header_h))
            canvas.alpha_composite(badge_layer, (0, int(w * 0.01)))
            strategy = "extend_solid_header"
        elif needs_tall_pad:
            target_h = max(h + bh, int(round(w / target_ar)))
            extra_h = target_h - h
            top_ext = max(min(extra_h, bh), int(extra_h * 0.78))
            bot_ext = max(0, extra_h - top_ext)

            canvas = Image.new("RGBA", (w, top_ext + h + bot_ext), (*top_info["edge_mean"], 255))
            if top_ext > 0:
                strip_h = max(12, int(h * 0.08))
                top_strip = work_img.crop((0, 0, w, strip_h)).transpose(Image.Transpose.FLIP_TOP_BOTTOM)
                top_fill = top_strip.resize((w, top_ext), Image.Resampling.BICUBIC).filter(ImageFilter.GaussianBlur(radius=18))
                canvas.paste(top_fill, (0, 0))
            if bot_ext > 0:
                strip_h = max(12, int(h * 0.08))
                bot_strip = work_img.crop((0, h - strip_h, w, h)).transpose(Image.Transpose.FLIP_TOP_BOTTOM)
                bot_fill = bot_strip.resize((w, bot_ext), Image.Resampling.BICUBIC).filter(ImageFilter.GaussianBlur(radius=18))
                canvas.paste(bot_fill, (0, top_ext + h))
            canvas.paste(work_img, (0, top_ext))
            badge_y = max(4, (top_ext - bh) // 2) if top_ext >= bh else int(w * 0.02)
            canvas.alpha_composite(badge_layer, (0, badge_y))
            strategy = "extend_aspect_header"
        else:
            canvas = work_img.copy()
            canvas.alpha_composite(badge_layer, (0, int(h * 0.025)))
            strategy = "direct_overlay"

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    save_image(canvas, output_path)
    return {
        "ok": True,
        "mode": "local_pixel_overlay",
        "coverStyle": cover_style,
        "strategy": strategy,
        "trimmedWatermark": trimmed_watermark,
        "width": canvas.size[0],
        "height": canvas.size[1],
        "outputPath": output_path,
    }


def save_image(img, output_path):
    ext = os.path.splitext(output_path)[1].lower()
    if ext in (".jpg", ".jpeg"):
        img.convert("RGB").save(output_path, format="JPEG", quality=95, subsampling=0)
    else:
        img.convert("RGBA").save(output_path, format="PNG")


def main():
    try:
        raw = sys.stdin.read().strip()
        cfg = json.loads(raw) if raw else {}
        res = compose_cover(cfg)
        print("__EAP_RESULT__" + json.dumps(res, ensure_ascii=False))
    except Exception as exc:
        err = {"ok": False, "code": "LOCAL_OVERLAY_FAILED", "reason": str(exc)}
        print("__EAP_RESULT__" + json.dumps(err, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
