"""打包 wxapp/cloudrun 为云托管上传用的 zip（正斜杠路径，排除 node_modules）。
用法：python wxapp/tools/pack_cloudrun.py  ->  dist/menu-api.zip
"""
import zipfile
import os
import sys

# 输出统一 UTF-8，不依赖启动方式
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8")
        except Exception:
            pass

SRC = os.path.join(os.path.dirname(__file__), '..', 'cloudrun')
OUT = os.path.join(os.path.dirname(__file__), '..', '..', 'dist', 'menu-api.zip')
EXCLUDE_DIRS = {'node_modules', '.git'}

with zipfile.ZipFile(OUT, 'w', zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(SRC):
        dirs[:] = [d for d in dirs if d not in EXCLUDE_DIRS]
        for f in files:
            p = os.path.join(root, f)
            arc = os.path.relpath(p, SRC).replace(os.sep, '/')
            z.write(p, arc)

print('打包完成:', os.path.abspath(OUT))
with zipfile.ZipFile(OUT) as z:
    for n in sorted(z.namelist()):
        print(' ', n)
