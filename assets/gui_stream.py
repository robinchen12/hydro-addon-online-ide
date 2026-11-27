#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""在线编程 · GUI 互动语言的画面采集器。

在 Xvfb 虚拟屏上循环抓屏，裁出真正有内容的区域后压成 JPEG，供 Node 端按请求
返回给浏览器。用法：gui_stream.py <输出 jpg> <元信息 json> [间隔秒]

输出：
  - 输出 jpg：最新一帧（JPEG）
  - 元信息 json：{"x","y","w","h","sw","sh","seq"}，浏览器用 x/y/w/h 把鼠标坐标
    换算回虚拟屏坐标；seq 是帧序号，Node 端靠它做「等新帧」的长轮询，避免重复推同一帧。

抓屏方式：
  1) 首选 Pillow 的 ImageGrab（走 XCB 直连，单帧约 5ms，CPU 很低）；
  2) 环境里 Pillow 没编进 xcb 时，退回 scrot 子进程（单帧 30~160ms，会明显慢）。

裁剪策略：
  1) 优先按「非黑像素包围盒」裁，Tk 窗口、弹出的对话框都能带上；
  2) 画面全黑（例如 pygame 本身就是黑底）时，退回到程序窗口的几何位置；
  3) 两者都取不到时保留上一帧，避免程序刚启动时闪黑屏。
"""
import io
import json
import os
import subprocess
import sys
import time

from PIL import Image, ImageGrab

out_path = sys.argv[1]
meta_path = sys.argv[2]
interval = float(sys.argv[3]) if len(sys.argv) > 3 else 0.05
shot_path = out_path + '.raw.png'
tmp_path = out_path + '.tmp.jpg'

display = os.environ.get('DISPLAY', ':0')
use_grab = True
seq = 0
prev_jpeg = None
stable_box = None
stable_area = 0
shrink_frames = 0
geom_cache = None
geom_tick = 0


def largest_window(screen_w, screen_h):
    """取虚拟屏上面积最大、且不是根窗口的那个窗口，返回 (x, y, w, h)。

    Tk / SDL 并不一定设置 _NET_WM_PID，所以不能按 pid 找；这里枚举所有可见
    窗口，排除和屏幕一样大的根窗口，再按面积挑最大的。
    """
    try:
        r = subprocess.run(
            ['xdotool', 'search', '--onlyvisible', '--class', '.*'],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=1.2,
        )
        ids = sorted({int(x) for x in r.stdout.decode().split() if x.isdigit()})
    except Exception:
        return None
    if not ids:
        return None
    root_candidate = ids[0]
    best = None
    best_area = -1
    for wid in ids:
        try:
            g = subprocess.run(
                ['xdotool', 'getwindowgeometry', '--shell', str(wid)],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=1.2,
            )
            info = {}
            for line in g.stdout.decode().splitlines():
                if '=' in line:
                    k, v = line.split('=', 1)
                    info[k.strip()] = v.strip()
            x, y = int(info.get('X', 0)), int(info.get('Y', 0))
            w, h = int(info.get('WIDTH', 0)), int(info.get('HEIGHT', 0))
        except Exception:
            continue
        if wid == root_candidate and w >= screen_w and h >= screen_h:
            continue
        if w > 0 and h > 0 and w * h > best_area:
            best_area = w * h
            best = (x, y, w, h)
    return best


def grab_screen():
    """抓一帧整屏，返回 RGB Image；失败返回 None。"""
    global use_grab
    if use_grab:
        try:
            return ImageGrab.grab(xdisplay=display)
        except Exception:
            use_grab = False
    try:
        r = subprocess.run(
            ['scrot', '-o', '-q', '85', shot_path],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if r.returncode != 0 or not os.path.exists(shot_path):
            return None
        return Image.open(shot_path).convert('RGB')
    except Exception:
        return None


while True:
    started = time.time()
    try:
        im = grab_screen()
        if im is None:
            time.sleep(interval)
            continue

        screen_w, screen_h = im.width, im.height
        box = None

        try:
            bbox = im.convert('L').point(lambda v: 255 if v > 8 else 0).getbbox()
            if bbox:
                # 紧贴窗口边缘裁，不留黑边（窗口管理器会画标题栏和边框，都在 bbox 里）
                pad = 0
                box = (
                    max(0, bbox[0] - pad), max(0, bbox[1] - pad),
                    min(im.width, bbox[2] + pad), min(im.height, bbox[3] + pad),
                )
        except Exception:
            box = None

        if not box:
            # 全黑画面：退回窗口几何
            geom_tick += 1
            if geom_cache is None or geom_tick % 20 == 1:
                geom_cache = largest_window(screen_w, screen_h)
            if geom_cache:
                gx, gy, gw, gh = geom_cache
                box = (max(0, gx), max(0, gy),
                       min(im.width, gx + gw), min(im.height, gy + gh))

        if not box:
            # 什么都取不到：保留上一帧
            time.sleep(interval)
            continue

        w = box[2] - box[0]
        h = box[3] - box[1]
        area = w * h
        if stable_box:
            # 向外取并集，避免画面轻微抖动；窗口移动 / 缩放（例如 SDL 先在 0,0
            # 建窗、窗口管理器再把它摆到中间）会让面积明显变化，连续两帧就重新对齐，
            # 否则会一直带着一大块黑边，看起来像画面没居中。
            stable_box = (
                min(stable_box[0], box[0]), min(stable_box[1], box[1]),
                max(stable_box[2], box[2]), max(stable_box[3], box[3]),
            )
            stable_area = (stable_box[2] - stable_box[0]) * (stable_box[3] - stable_box[1])
            if area < stable_area * 0.85:
                shrink_frames += 1
                if shrink_frames >= 2:
                    stable_box, shrink_frames = box, 0
                    stable_area = area
            else:
                shrink_frames = 0
            box = stable_box
        else:
            stable_box, stable_area = box, area

        # 同样的像素编出来的 JPEG 字节完全一致，用它判断这一帧有没有变化：
        # 画面没动就不写盘、不递增 seq，浏览器那边靠长轮询自然空转，不会白传图。
        buf = io.BytesIO()
        im.crop(box).save(buf, 'JPEG', quality=78)
        data = buf.getvalue()
        if data == prev_jpeg:
            elapsed = time.time() - started
            if elapsed < interval:
                time.sleep(interval - elapsed)
            continue
        prev_jpeg = data

        with open(tmp_path, 'wb') as f:
            f.write(data)
        os.replace(tmp_path, out_path)

        seq += 1
        meta = {
            'x': box[0], 'y': box[1],
            'w': box[2] - box[0], 'h': box[3] - box[1],
            'sw': screen_w, 'sh': screen_h,
            'seq': seq,
        }
        with open(meta_path + '.tmp', 'w', encoding='utf-8') as f:
            json.dump(meta, f)
        os.replace(meta_path + '.tmp', meta_path)
    except Exception:
        pass

    elapsed = time.time() - started
    if elapsed < interval:
        time.sleep(interval - elapsed)
