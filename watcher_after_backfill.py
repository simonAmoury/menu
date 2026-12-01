"""监视 backfill_covers.py 跑完，自动跑 export_wx_data.py + 部署 recipes 云函数。
判断「跑完」的逻辑：连续 N 次轮询（间隔 30s）待补数不再下降，认为已收敛。
用法：python -u watcher_after_backfill.py
"""
import json
import os
import subprocess
import time

ROOT = r'd:\hub\menu'
RECIPES = os.path.join(ROOT, 'data', 'recipes.json')
EXPORT = os.path.join(ROOT, 'wxapp', 'tools', 'export_wx_data.py')
CLI = r'D:\work\微信web开发者工具\cli.bat'
ENV = os.getenv('MENU_CLOUD_ENV_ID', '')  # 云环境 ID 通过环境变量注入，不硬编码
PROJ = os.path.join(ROOT, 'wxapp')

POLL_INTERVAL = 30          # 每 30 秒看一次
STABLE_THRESHOLD = 4        # 连续 4 次（2 分钟）待补数不变，认为跑完


def pending():
    with open(RECIPES, encoding='utf-8') as f:
        data = json.load(f)
    return sum(1 for r in data if r.get('cover_remote') and not r.get('cover'))


def log(msg):
    print(f"[watcher {time.strftime('%H:%M:%S')}] {msg}", flush=True)


def main():
    log(f'启动监视：每 {POLL_INTERVAL}s 轮询，连续 {STABLE_THRESHOLD} 次不变即触发导出+部署')
    last = None
    stable = 0
    while True:
        try:
            n = pending()
        except Exception as e:
            log(f'读取失败: {e}')
            time.sleep(POLL_INTERVAL)
            continue
        if last is None or n < last:
            stable = 0
        elif n == last:
            stable += 1
        log(f'待补 {n}  稳定计数 {stable}/{STABLE_THRESHOLD}')
        if stable >= STABLE_THRESHOLD:
            log('判定 backfill 已收敛，开始导出')
            break
        last = n
        time.sleep(POLL_INTERVAL)

    # 1) export
    r = subprocess.run(['python', '-u', EXPORT], capture_output=True, text=True, encoding='utf-8', errors='replace')
    log('export 退出码 ' + str(r.returncode))
    if r.returncode != 0:
        log('export 失败：\n' + (r.stderr or r.stdout)[-2000:])
        return
    log('export 输出尾部：\n' + (r.stdout or '')[-800:])

    # 2) 部署 recipes
    r = subprocess.run([CLI, 'cloud', 'functions', 'deploy',
                        '--env', ENV, '--project', PROJ,
                        '--names', 'recipes', '--remote-npm-install'],
                       capture_output=True, text=True, encoding='utf-8', errors='replace', shell=True)
    log('deploy 退出码 ' + str(r.returncode))
    tail = (r.stdout or '')[-1500:]
    log('deploy 输出尾部：\n' + tail)
    log('全部完成')


if __name__ == '__main__':
    main()
