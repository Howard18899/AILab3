@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
title 课程实验室 - 重置空白演示 6769
where node >nul 2>nul
if errorlevel 1 (
  echo 请先安装 Node.js 22.23.4 或兼容的新版本。
  pause
  exit /b 1
)
echo 请先关闭空白演示服务。当前空白演示的数据将备份到 blank-demo-backups。
echo 重置后仅保留新建的管理员账号，初始密码将重新生成。预设演示及正式数据不受影响。
choice /C YN /N /M "确认重置空白演示吗？[Y/N] "
if not "%errorlevel%"=="1" exit /b 0
node scripts/demo.mjs --blank --reset --open
if errorlevel 1 pause
