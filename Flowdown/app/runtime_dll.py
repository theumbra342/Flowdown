"""Private Windows inference DLL search and ordered, absolute-path preloading."""

import ctypes
import os
import pathlib

CUDA_DLLS = (
    ("cublas", "cublasLt64_12.dll"),
    ("cublas", "cublas64_12.dll"),
    ("cufft", "cufft64_11.dll"),
    ("cuda_runtime", "cudart64_12.dll"),
    ("cudnn", "cudnn64_9.dll"),
)


def prepare(deps, backend, application):
    if os.name != "nt":
        return []
    deps = pathlib.Path(deps).resolve()
    application = pathlib.Path(application).resolve()
    directories = [
        deps / "numpy.libs",
        deps / "onnxruntime" / "capi",
        application / "runtime",
        application / "deps" / "PySide6",
    ]
    directories.extend(
        deps / "nvidia" / name / "bin"
        for name in ("cuda_runtime", "cublas", "cudnn", "cufft", "cuda_nvrtc", "nvjitlink")
    )
    directories = [p for p in directories if p.is_dir()]
    # ORT's native provider and cuDNN's delayed loads do not all use Python's
    # DLL search flags. PATH is private to this disposable worker process.
    os.environ["PATH"] = (
        ";".join(map(str, directories))
        + (";" if os.environ.get("PATH") else "")
        + os.environ.get("PATH", "")
    )
    handles = [os.add_dll_directory(str(p)) for p in directories]
    if backend != "cuda":
        return handles
    msvc = application / "deps" / "PySide6"
    for filename in ("vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"):
        path = msvc / filename
        if not path.is_file():
            raise ValueError(
                "MSVC dosyası eksik: " + str(path) + ". Tam uygulama paketini yeniden çıkart."
            )
        try:
            handles.append(ctypes.WinDLL(str(path)))
        except OSError as error:
            raise ValueError(
                "MSVC kütüphanesi yüklenemedi: " + str(path) + " | " + str(error)
            ) from error
    for package, filename in CUDA_DLLS:
        path = deps / "nvidia" / package / "bin" / filename
        if not path.is_file():
            raise ValueError(
                "CUDA dosyası eksik: "
                + str(path)
                + ". NVIDIA motorunda Motoru kur / onar düğmesini kullan."
            )
        try:
            handles.append(ctypes.WinDLL(str(path)))
        except OSError as error:
            raise ValueError(
                "CUDA kütüphanesi mevcut ama yüklenemedi: " + str(path) + " | " + str(error)
            ) from error
    return handles
