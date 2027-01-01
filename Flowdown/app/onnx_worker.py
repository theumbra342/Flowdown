"""Isolated ONNX raw-frame worker. stdout is pixels; stderr is status only."""

import concurrent.futures
import ctypes
import os
import pathlib
import queue
import sys


def exception_details(error):
    chain = []
    seen = set()
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        chain.append(type(error).__name__ + ": " + str(error)[-1800:])
        error = error.__cause__ or error.__context__
    return "\n".join(reversed(chain[-4:]))


def dml_devices():
    from ctypes import wintypes as wt

    class GUID(ctypes.Structure):
        _fields_ = [("a", wt.DWORD), ("b", wt.WORD), ("c", wt.WORD), ("d", ctypes.c_ubyte * 8)]

    class LUID(ctypes.Structure):
        _fields_ = [("low", wt.DWORD), ("high", wt.LONG)]

    class DESC(ctypes.Structure):
        _fields_ = [
            ("name", wt.WCHAR * 128),
            ("vendor", wt.UINT),
            ("device", wt.UINT),
            ("subsys", wt.UINT),
            ("revision", wt.UINT),
            ("dedicated", ctypes.c_size_t),
            ("system", ctypes.c_size_t),
            ("shared", ctypes.c_size_t),
            ("luid", LUID),
            ("flags", wt.UINT),
        ]

    def method(pointer, index, result, args):
        table = ctypes.cast(pointer, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
        return ctypes.WINFUNCTYPE(result, ctypes.c_void_p, *args)(table[index])

    dll = ctypes.WinDLL("dxgi.dll")
    factory = ctypes.c_void_p()
    guid = GUID(
        0x770AAE78,
        0xF26F,
        0x4DBA,
        (ctypes.c_ubyte * 8)(0xA8, 0x29, 0x25, 0x3C, 0x83, 0xD1, 0xB3, 0x87),
    )
    create = dll.CreateDXGIFactory1
    create.argtypes = [ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
    create.restype = ctypes.c_long
    if create(ctypes.byref(guid), ctypes.byref(factory)) < 0:
        raise ValueError("Ekran kartları okunamadı.")
    devices = []
    try:
        enum = method(factory, 12, ctypes.c_long, [wt.UINT, ctypes.POINTER(ctypes.c_void_p)])
        for i in range(32):
            adapter = ctypes.c_void_p()
            if enum(factory, i, ctypes.byref(adapter)) < 0:
                break
            try:
                desc = DESC()
                if (
                    method(adapter, 10, ctypes.c_long, [ctypes.POINTER(DESC)])(
                        adapter, ctypes.byref(desc)
                    )
                    >= 0
                    and not desc.flags & 2
                ):
                    devices.append(
                        dict(
                            id=i,
                            name=desc.name,
                            memory=int(desc.dedicated) or min(int(desc.shared), 1024**3),
                            vendor=desc.vendor,
                        )
                    )
            finally:
                method(adapter, 2, ctypes.c_ulong, [])(adapter)
    finally:
        method(factory, 2, ctypes.c_ulong, [])(factory)
    return devices


def cuda_devices():
    dll = ctypes.WinDLL("nvcuda.dll")
    if dll.cuInit(0):
        raise ValueError("NVIDIA CUDA sürücüsü başlatılamadı. Sürücüyü güncelle.")
    count = ctypes.c_int()
    if dll.cuDeviceGetCount(ctypes.byref(count)):
        raise ValueError("CUDA ekran kartları okunamadı.")
    devices = []
    for i in range(count.value):
        device = ctypes.c_int()
        name = ctypes.create_string_buffer(256)
        memory = ctypes.c_size_t()
        if (
            dll.cuDeviceGet(ctypes.byref(device), i)
            or dll.cuDeviceGetName(name, 256, device)
            or dll.cuDeviceTotalMem_v2(ctypes.byref(memory), device)
        ):
            continue
        devices.append(dict(id=i, name=name.value.decode("utf-8", "replace"), memory=memory.value))
    return devices


def worker_limit(requested, width, height, scale, tile, memory, model_size):
    if requested not in range(11):
        raise ValueError("Paralellik 0–10 aralığında olmalı.")
    # Bound full-frame float/RGB storage as well as conservative GPU tile workspace.
    host_slots = max(1, (512 * 1024**2) // (width * height * 3 * (5 + 5 * scale * scale)))
    per_worker = max(256 * 1024**2, model_size * 3 + (tile + 64) ** 2 * 64 * 2 * 64)
    gpu_slots = max(1, int(memory * 0.65) // per_worker)
    auto = 2 if memory >= 4 * 1024**3 else 1
    return max(1, min(requested or auto, 10, host_slots, gpu_slots))


def main():
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    if len(sys.argv) != 10:
        raise ValueError("Geçersiz motor parametreleri.")
    w, h, scale, tile = map(int, sys.argv[1:5])
    gpu = sys.argv[5]
    requested = int(sys.argv[6])
    model = pathlib.Path(sys.argv[7])
    backend = sys.argv[8]
    deps = pathlib.Path(sys.argv[9])
    if w < 8 or h < 8 or w > 4096 or h > 4096 or scale not in (2, 4) or tile not in (64, 128, 256):
        raise ValueError("Geçersiz görüntü ayarı.")
    handles = []
    if os.name == "nt":
        import msvcrt

        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
        sys.path.insert(0, str(deps))
        import runtime_dll

        handles = runtime_dll.prepare(deps, backend, pathlib.Path(__file__).resolve().parents[1])
    import numpy as np
    import onnxruntime as ort

    provider = {
        "cuda": "CUDAExecutionProvider",
        "dml": "DmlExecutionProvider",
        "cpu-test": "CPUExecutionProvider",
    }.get(backend)
    if not provider or backend == "cpu-test" and os.name == "nt":
        raise ValueError("Geçersiz GPU motoru.")
    if provider not in ort.get_available_providers():
        raise ValueError(
            "Seçilen GPU motoru yüklenemedi. Motoru yeniden kur / ekran kartı sürücüsünü kontrol et."
        )
    if backend == "cpu-test":
        devices = [dict(id=0, name="CI CPU test only", memory=8 * 1024**3)]
    else:
        devices = cuda_devices() if backend == "cuda" else dml_devices()
    if not devices:
        raise ValueError("Uyumlu ekran kartı bulunamadı.")
    if gpu == "auto":
        device = max(
            devices,
            key=lambda d: ((d.get("vendor") == 0x1002) if backend == "dml" else False, d["memory"]),
        )
    else:
        device = next((d for d in devices if d["id"] == int(gpu)), None)
        if device is None:
            raise ValueError("Seçilen GPU bulunamadı.")
    workers = worker_limit(requested, w, h, scale, tile, device["memory"], model.stat().st_size)
    data = model.read_bytes()
    sessions = queue.Queue()
    for _ in range(workers):
        options = ort.SessionOptions()
        options.enable_mem_pattern = False
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        options.intra_op_num_threads = 1
        options.inter_op_num_threads = 1
        settings = {"device_id": str(device["id"])}
        if backend == "cuda":
            settings.update(
                cudnn_conv_use_max_workspace="0",
                gpu_mem_limit=str(max(256 * 1024**2, int(device["memory"] * 0.65 / workers))),
                cudnn_conv_algo_search="HEURISTIC",
            )
        session = ort.InferenceSession(data, sess_options=options, providers=[(provider, settings)])
        session.disable_fallback()
        if session.get_providers()[0] != provider:
            raise ValueError("GPU motoru etkinleştirilemedi; işlem CPU’ya aktarılmadı.")
        inputs = session.get_inputs()
        outputs = session.get_outputs()
        if (
            len(inputs) != 1
            or len(outputs) != 1
            or inputs[0].type != "tensor(float)"
            or outputs[0].type != "tensor(float)"
            or len(inputs[0].shape) != 4
            or inputs[0].shape[1] != 3
        ):
            raise ValueError(
                "Model tek RGB NCHW float32 giriş/çıkış kullanmalı; FP16 ağırlıklar desteklenir."
            )
        sessions.put(session)
    del data
    print(
        f"READY {backend.upper()} GPU {device['id']} {device['name']} | workers={workers} / requested={requested or 'auto'} | memory={device['memory'] // 1024**2}MB | FP16 weights / native {scale}x",
        file=sys.stderr,
        flush=True,
    )

    def infer(raw):
        session = sessions.get()
        try:
            image = np.frombuffer(raw, dtype=np.uint8).reshape(h, w, 3)
            result = np.empty((h * scale, w * scale, 3), dtype=np.uint8)
            for y in range(0, h, tile):
                for x in range(0, w, tile):
                    y1 = max(0, y - 32)
                    x1 = max(0, x - 32)
                    y2 = min(h, y + tile + 32)
                    x2 = min(w, x + tile + 32)
                    patch = image[y1:y2, x1:x2]
                    if patch.shape[0] % 2 or patch.shape[1] % 2:
                        patch = np.pad(
                            patch,
                            ((0, patch.shape[0] % 2), (0, patch.shape[1] % 2), (0, 0)),
                            mode="edge",
                        )
                    feed = (
                        np.ascontiguousarray(patch.transpose(2, 0, 1)[None], dtype=np.float32) / 255
                    )
                    output = session.run(None, {session.get_inputs()[0].name: feed})[0]
                    if output.shape != (1, 3, patch.shape[0] * scale, patch.shape[1] * scale):
                        raise ValueError("Model gerçek seçilen 2× / 4× oranını üretmiyor.")
                    if not np.isfinite(output).all():
                        raise ValueError("Model geçersiz piksel üretti.")
                    yy = (y - y1) * scale
                    xx = (x - x1) * scale
                    hh = min(tile, h - y) * scale
                    ww = min(tile, w - x) * scale
                    crop = output[0, :, yy : yy + hh, xx : xx + ww].transpose(1, 2, 0)
                    result[y * scale : y * scale + hh, x * scale : x * scale + ww] = np.rint(
                        np.clip(crop, 0, 1) * 255
                    ).astype(np.uint8)
            return result.tobytes()
        finally:
            sessions.put(session)

    size = w * h * 3
    pending = []
    frames = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as executor:
        while True:
            raw = bytearray()
            while len(raw) < size:
                block = sys.stdin.buffer.read(size - len(raw))
                if not block:
                    break
                raw.extend(block)
            if not raw:
                break
            if len(raw) != size:
                raise ValueError("Eksik video karesi.")
            pending.append(executor.submit(infer, bytes(raw)))
            if len(pending) >= workers:
                sys.stdout.buffer.write(pending.pop(0).result())
                sys.stdout.buffer.flush()
                frames += 1
                print(f"FRAME {frames}", file=sys.stderr, flush=True)
        for future in pending:
            sys.stdout.buffer.write(future.result())
            sys.stdout.buffer.flush()
            frames += 1
            print(f"FRAME {frames}", file=sys.stderr, flush=True)
    if not frames:
        raise ValueError("Video karesi alınamadı.")
    print(f"DONE {frames}", file=sys.stderr, flush=True)


if __name__ == "__main__":
    try:
        main()
    except BaseException as error:
        print("ERROR " + exception_details(error), file=sys.stderr, flush=True)
        os._exit(5)
