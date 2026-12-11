@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ======================================================
echo   Gemini 猫娘观察台 · 反重力观察窗 一键卸载程序
echo ======================================================
echo.
node setup.cjs --uninstall
if errorlevel 1 (
  echo.
  echo [!] 卸载遇到问题，请查看上方报错信息。
  pause
  exit /b 1
)
echo.
echo [√] 已干净卸载 Gemini 猫娘观察台插件！
timeout /t 3 >nul
