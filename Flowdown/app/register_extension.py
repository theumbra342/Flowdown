"""Per-user Brave native-host registration. No administrator rights required."""

import json
import os
import pathlib
import sys
from extension_identity import EXTENSION_ID, HOST_NAME

ROOT = pathlib.Path(__file__).resolve().parents[1]
REGISTRY_KEYS = [
    r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts" + "\\" + HOST_NAME,
    r"Software\Google\Chrome\NativeMessagingHosts" + "\\" + HOST_NAME,
    r"Software\Chromium\NativeMessagingHosts" + "\\" + HOST_NAME,
]


def host_manifest():
    return {
        "name": HOST_NAME,
        "description": "Akis Indir Brave local bridge",
        "path": str(ROOT / "NativeHost.cmd"),
        "type": "stdio",
        "allowed_origins": ["chrome-extension://" + EXTENSION_ID + "/"],
    }


def main():
    if os.name != "nt":
        raise RuntimeError("Bu kurulum Windows içindir.")
    import winreg

    uninstall = "--uninstall" in sys.argv
    path = ROOT / "native-host.json"
    if not uninstall:
        if not (ROOT / "runtime" / "python.exe").exists():
            raise RuntimeError("Program dosyaları eksik. Güncellemeyi ana program klasörüne çıkar.")
        path.write_text(json.dumps(host_manifest(), ensure_ascii=False, indent=2), encoding="utf-8")
    for name in REGISTRY_KEYS:
        if uninstall:
            try:
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER, name, 0, winreg.KEY_READ) as key:
                    registered = winreg.QueryValueEx(key, "")[0]
                if pathlib.Path(registered).resolve() == path.resolve():
                    winreg.DeleteKey(winreg.HKEY_CURRENT_USER, name)
            except FileNotFoundError:
                pass
        else:
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER, name) as key:
                winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(path))
    print(
        "Bağlantı kaldırıldı."
        if uninstall
        else "Bağlantı kuruldu. Brave uzantılar sayfasından extension klasörünü yükle."
    )
    if not uninstall:
        print("Uzantı kimliği: " + EXTENSION_ID + "\nUzantı klasörü: " + str(ROOT / "extension"))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("Kurulum hatası: " + str(e))
        raise SystemExit(1)
