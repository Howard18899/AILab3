@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
title 课程实验室 - 空白演示 6769
where node >nul 2>nul
if errorlevel 1 (
  echo 请先安装 Node.js 22.23.4 或兼容的新版本。
  pause
  exit /b 1
)
node scripts/demo.mjs --blank --open
if errorlevel 1 pause
