# 宣伝動画の動きの量を測る（「バタバタして見える」を数字で確かめるため）
#   python3 -I motion.py out/egov-himotoki-promo.mp4 out/tl-egov-himotoki-promo.js
# 1 コマごとに、前のコマとの差（480×270 の灰色にして、画素の差の平均）を出し、場面ごとに
#   - 止まっている割合（差がしきい値より小さいコマ）
#   - 0.5 秒以上続けて止まっている区間の数と、いちばん長い区間
#   - 動きの山（大きく動いているかたまり）の数
# を並べる。止まっているコマは、見る人が読める時間
import json, subprocess, sys
import numpy as np

video, tlfile = sys.argv[1], sys.argv[2]
tl = json.loads(open(tlfile, encoding='utf-8').read().split('=', 1)[1].rstrip().rstrip(';'))
W, H = 480, 270
raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', video, '-vf', f'scale={W}:{H},format=gray', '-f', 'rawvideo', '-'], capture_output=True, check=True).stdout
frames = np.frombuffer(raw, np.uint8).reshape(-1, H, W).astype(np.int16)
fps = tl['fps']
diff = np.concatenate([[0], np.abs(np.diff(frames, axis=0)).mean(axis=(1, 2))])
STILL = 0.15   # これより小さい差は止まっていると見る（字の大きさの画面で、目に見える動きはこれを大きく超える）
still = diff < STILL

def runs(mask):
    out, i = [], 0
    while i < len(mask):
        if mask[i]:
            j = i
            while j < len(mask) and mask[j]: j += 1
            out.append((i, j)); i = j
        else: i += 1
    return out

bounds = [(s['key'], s['start'], s['start'] + s['dur']) for s in tl['scenes']]
if tl.get('end'): bounds.append(('end', bounds[-1][2], bounds[-1][2] + tl['end']['dur']))
print(f"{'場面':6} {'秒':>11} {'止まる割合':>6} {'0.5秒以上止まる区間':>10} {'最長':>6} {'動きの山':>5}")
for key, a, b in bounds:
    ia, ib = int(round(a * fps)), int(round(b * fps))
    m = still[ia:ib]
    long = [(x, y) for x, y in runs(m) if (y - x) / fps >= 0.5]
    peaks = runs(diff[ia:ib] > 1.0)
    print(f"{key:6} {a:5.1f}〜{b:5.1f} {m.mean() * 100:5.0f}% {len(long):>10} {max([(y - x) / fps for x, y in long] or [0]):5.2f}秒 {len(peaks):>5}")
    print('        止まる区間: ' + '、'.join(f"{a + x / fps:.1f}〜{a + y / fps:.1f}" for x, y in long))
print(f"全体：止まる割合 {still.mean() * 100:.0f}%（{len(frames) / fps:.1f} 秒）")
