@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ======================================================
echo   Gemini 猫娘观察台 · Liquid Glass (Zero-ASAR v1.4.0)
echo ======================================================
echo.
echo 正在部署原生插件、同步猫娘皮肤与音效，并启用免改 app.asar 动态 CDP 注入...
echo (不修改客户端 app.asar，更新 Antigravity 永不丢失，与 Obsidian Prism 无损共存)
echo.
node setup.cjs
if errorlevel 1 (
  echo.
  echo [!] 安装遇到问题，请确认已安装 Node.js 22+ 且拥有用户配置目录写入权限。
  pause
  exit /b 1
)
echo.
echo [√] 部署完成！若 Antigravity 已带调试端口运行，猫娘挂件将在数秒内自动浮现。
timeout /t 3 >nul
