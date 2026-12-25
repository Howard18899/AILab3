@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
echo 仅恢复本机预设演示，原数据将自动备份。请先关闭本地预设演示窗口。
choice /C YN /N /M "确认恢复本地初始预设？ [Y/N] "
if not "%ERRORLEVEL%"=="1" exit /b 0
node scripts\restore-sample.mjs --local
if errorlevel 1 (
  echo 恢复失败，请查看上面的提示。
  pause
  exit /b 1
)
call 启动演示.bat
