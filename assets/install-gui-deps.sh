#!/usr/bin/env bash
# 在线编程 · GUI 互动 运行依赖一键安装
#
# 用法（服务器上以 root 执行）：
#   bash /root/.hydro/addons/online-ide/assets/install-gui-deps.sh
#
# 装完立即生效，不需要重启 Hydro：插件在下次点「运行」时自动复用这些依赖。

set -u

if [ "$(id -u)" -ne 0 ]; then
    echo "[错误] 请用 root 运行：sudo bash $0"
    exit 1
fi

echo "==> 1/3 安装系统包（tkinter / Pillow / pygame / Pygame Zero / Xvfb / scrot / xdotool / openbox）"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq || true

# python3-pgzero 在 24.04 及更早的官方源里没有，失败时退回 pip
apt-get install -y -qq \
    python3-tk python3-pil python3-pygame python3-numpy \
    xvfb scrot xdotool openbox 2>&1 | tail -5

if ! apt-get install -y -qq python3-pgzero 2>&1 | tail -3; then
    echo "[提示] 官方源里没有 python3-pgzero，改用 pip 安装"
    apt-get install -y -qq python3-pip 2>&1 | tail -3
    python3 -m pip install --break-system-packages -q pgzero || pip3 install -q pgzero
fi

echo "==> 2/3 校验 Python 模块"
python3 - <<'PY'
mods = [('tkinter', 'tkinter'), ('PIL', 'Pillow'), ('pygame', 'pygame'), ('pgzero', 'Pygame Zero'), ('numpy', 'numpy')]
ok = True
for mod, name in mods:
    try:
        __import__(mod)
        print('   [OK] %s' % name)
    except Exception as e:
        ok = False
        print('   [FAIL] %s -> %s' % (name, e))
raise SystemExit(0 if ok else 1)
PY

echo "==> 3/3 校验命令行工具"
miss=0
for b in Xvfb scrot xdotool openbox; do
    if command -v "$b" >/dev/null 2>&1; then
        echo "   [OK] $b"
    else
        echo "   [FAIL] $b 未找到"
        miss=1
    fi
done

if [ "$miss" -eq 0 ]; then
    echo "==> 完成：GUI 互动可以正常使用（tkinter / pygame / Pygame Zero 均已就绪）"
else
    echo "==> 有依赖缺失，请检查上面的 FAIL 项"
    exit 1
fi
