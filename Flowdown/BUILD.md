# Windows x64

For a development checkout, extract the matching Windows Release ZIP into a clean work folder. Use the extracted Flowdown directory as the runtime base. Overlay the contents of this source directory on that base. The source archive excludes Electron binaries, Node package installations, Python runtime, multimedia tools and model weights. See THIRD_PARTY.txt, engine/README.md and the browser package manifests for versions and upstream references.

Use the packaged runtime to start the application from the Flowdown directory:

```powershell
.\runtime\python.exe -B -X utf8 app/main.py
```

To rebuild the launcher from Windows PowerShell with the .NET Framework compiler:

```powershell
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /win32icon:icon.ico /out:Flowdown.exe .\launcher.cs
```

The application uses two separate browser shells. Both read the language from the same desktop preferences. Their cookies and web profiles remain separate. The application's previous data directory, browser IDs, extension host name and pairing scheme are retained for compatibility. Use a separate test account for local development.
