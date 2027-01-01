@echo off
setlocal
if exist "%~dp0..\..\AkisIndir-Debug\AkisIndir-Debug.exe" (
    start "" "%~dp0..\..\AkisIndir-Debug\AkisIndir-Debug.exe"
) else (
    echo Hata inceleme araclari AkisIndir-Debug surumune tasindi.
    echo AkisIndir-Debug klasorundeki AkisIndir-Debug.exe dosyasini ac.
    pause
)
