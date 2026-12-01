#!/usr/bin/env bash
# 一键重启菜谱助手 Web 服务（不影响正在跑的爬虫）
cd "$(dirname "$0")"

# 1. 停掉旧服务
powershell -NoProfile -ExecutionPolicy Bypass -File stop_server.ps1
sleep 1

# 2. 启动新服务（后台运行，日志写 server.log）
nohup python -m uvicorn app.main:app --port 8000 > server.log 2>&1 &
sleep 3

# 3. 健康检查
echo "服务状态："
curl -s http://127.0.0.1:8000/api/mode && echo && echo "已就绪：http://127.0.0.1:8000"
