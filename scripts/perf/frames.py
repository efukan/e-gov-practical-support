#!/usr/bin/env python3
"""
scripts/perf/frames.py

inject-bench.js / scroll-perf.js の --screencast で撮ったコマ（f<番号>_<時刻>.jpg）を調べる。Pillow が要る。

使い方:
  python3 scripts/perf/frames.py analyze <フォルダ> <timeOrigin>
      本文の範囲の色（括弧・接続詞の赤、定義語の緑、薄字の灰、リンクの青）の画素数が、
      最後のコマの 90% に達した時刻（秒、ページの読み込み開始から）を出す
  python3 scripts/perf/frames.py strip <フォルダ> <timeOrigin> <out.jpg> <秒> [<秒> ...]
      指定した時刻より前で最後のコマを、本文の一部だけ切り出して縦に並べる

timeOrigin は inject-bench.js が出す値（秒）。0 を渡すとコマの時刻をそのまま使う。
"""

import glob
import os
import sys

from PIL import Image, ImageDraw

REFS = {'red': (180, 35, 30), 'green': (0, 105, 92), 'gray': (131, 138, 151), 'blue_link': (0, 0, 238)}


def load_frames(d, t0):
    out = []
    for f in glob.glob(os.path.join(d, 'f*.jpg')):
        parts = os.path.basename(f)[:-4].split('_')
        if len(parts) < 2:
            continue
        out.append((float(parts[1]) - t0, f))
    return sorted(out)


def near(c, ref, tol=40):
    return all(abs(c[i] - ref[i]) < tol for i in range(3))


def analyze(d, t0):
    rows = []
    for ts, f in load_frames(d, t0):
        im = Image.open(f).convert('RGB')
        w, h = im.size
        box = im.crop((int(w * 0.22), int(h * 0.18), int(w * 0.98), int(h * 0.95))).resize((300, 200))
        px = list(box.get_flattened_data() if hasattr(box, 'get_flattened_data') else box.getdata())
        rows.append((ts, {k: sum(1 for p in px if near(p, v)) for k, v in REFS.items()}))
    if not rows:
        print('コマがありません')
        return
    final = rows[-1][1]
    print('final', final)
    for k in ['blue_link', 'gray', 'red', 'green']:
        target = final[k] * 0.9
        hit = next((ts for ts, c in rows if final[k] > 20 and c[k] >= target), None)
        print(f'{k:10s} 90% at', None if hit is None else round(hit, 2))


def strip(d, t0, out, times):
    frames = load_frames(d, t0)
    tiles = []
    for t in times:
        cand = [f for ts, f in frames if ts <= t]
        if not cand:
            continue
        im = Image.open(cand[-1]).convert('RGB')
        w, h = im.size
        crop = im.crop((int(w * 0.22), int(h * 0.32), int(w * 0.98), int(h * 0.62)))
        dr = ImageDraw.Draw(crop)
        dr.rectangle((0, 0, 70, 16), fill='black')
        dr.text((3, 2), f'{t:.2f}s', fill='yellow')
        tiles.append(crop)
    if not tiles:
        print('該当するコマがありません')
        return
    img = Image.new('RGB', (max(t.width for t in tiles), sum(t.height for t in tiles)), 'white')
    y = 0
    for t in tiles:
        img.paste(t, (0, y))
        y += t.height
    img.save(out, quality=80)
    print('saved', out, len(tiles))


def main():
    if len(sys.argv) >= 4 and sys.argv[1] == 'analyze':
        analyze(sys.argv[2], float(sys.argv[3]))
    elif len(sys.argv) >= 6 and sys.argv[1] == 'strip':
        strip(sys.argv[2], float(sys.argv[3]), sys.argv[4], [float(x) for x in sys.argv[5:]])
    else:
        print(__doc__)
        sys.exit(1)


if __name__ == '__main__':
    main()
