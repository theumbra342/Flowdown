@echo off
cd /d "%~dp0..\"
"runtime\python.exe" "app\register_extension.py" --uninstall
pause
