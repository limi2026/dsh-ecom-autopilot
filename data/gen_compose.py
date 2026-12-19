#!/usr/bin/env python3
# 一步垫图合成：主卡实拍底图 100% 锁主体像素；仅做背景打光氛围（暗角+暖侧光）并叠加<=2处卖点贴纸。
import numpy as np
from PIL import Image, ImageDraw, ImageFont

SRC = "/Users/cz/.dsh/ecom-autopilot/plugin/data/uploads/002_mwyo1vo1.jpg"
OUT = "/Users/cz/.dsh/ecom-autopilot/plugin/data/uploads/005_mwynqgen1.jpg"
FONT = "/System/Library/Fonts/STHeiti Medium.ttc"

im = Image.open(SRC).convert("RGB")
W, H = im.size
arr = np.asarray(im).astype(np.float32)
yy, xx = np.mgrid[0:H, 0:W]
cx, cy = W / 2, H / 2

# ---------- 打光氛围：暖调左上侧光 + 四角暗角；不改商品本体结构 ----------
# 暖侧光（左上强、右下弱）
light = np.clip(1.0 - (((xx - 140) ** 2 + (yy - 120) ** 2) ** 0.5) / 900.0, 0, 1)[..., None]
arr = arr + light * np.array([10, 7, 2], dtype=np.float32)  # 轻微暖色补光
# 暗角：越靠边越暗，营造深色桌面聚焦感
rn = np.sqrt(((xx - cx) / cx) ** 2 + ((yy - cy) / cy) ** 2)
vig = np.clip(1.10 - 0.42 * rn ** 1.7, 0.55, 1.05)[..., None]
arr = arr * vig
arr = np.clip(arr, 0, 255).astype(np.uint8)
result = Image.fromarray(arr, "RGB")

# ---------- 卖点贴纸（<=2 处；避开“防尘网/轻薄软壳基础款”避坑词与广告法违禁词） ----------
d = ImageDraw.Draw(result)
f_badge = ImageFont.truetype(FONT, 22)
f_sub = ImageFont.truetype(FONT, 17)
# 贴纸1：左上材质角标
bx, by = 34, 34
d.rounded_rectangle([bx, by, bx + 196, by + 60], radius=14, fill=(247, 245, 240))
d.rounded_rectangle([bx + 8, by + 10, bx + 14, by + 50], radius=3, fill=(201, 158, 74))
d.text((bx + 28, by + 8), "德国拜耳TPU", font=f_badge, fill=(28, 26, 24))
d.text((bx + 28, by + 34), "高透抗黄变", font=f_sub, fill=(110, 100, 88))
# 贴纸2：底部卖点条
bar_y = 706
d.rounded_rectangle([70, bar_y, 730, bar_y + 66], radius=18, fill=(22, 21, 20))
for i, txt in enumerate(["商务极简", "超薄裸机手感", "镜头全包防摔"]):
    cx2 = 138 + i * 232
    d.text((cx2, bar_y + 18), txt, font=f_badge, fill=(240, 232, 216))
    if i < 2:
        d.line([(cx2 + 148, bar_y + 20), (cx2 + 148, bar_y + 46)], fill=(130, 118, 100), width=2)

result.save(OUT, quality=95)
print("saved", OUT, result.size)
