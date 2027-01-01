# Akış İndir persistent AI stream bridge

The original RealESRGAN implementation/shaders remain BSD-licensed upstream
code. This bridge loads one network per job, consumes raw 8-bit RGB frames
(BGR on Windows to match upstream WIC conventions), and writes raw restored
frames in input order. ffmpeg decode/encode run concurrently through bounded
OS pipes. No PNG staging or batch re-launches are required.

Upstream pins used for this build:
- Real-ESRGAN-ncnn-vulkan: 37026f49824c5cf84062e7c6a5dd71445dcf610f
- ncnn: 6125c9f47cd14b589de0521350668cf9d3d37e3c
- glslang: 4afd69177258d0636f78d2c4efb823ab6382a187

Build: clone those revisions with submodules, install CMake, Ninja,
Vulkan SDK headers/library and host glslangValidator. Add `#include <cstdint>`
to pinned glslang/glslang/MachineIndependent/SymbolTable.h for modern MinGW.
Configure this directory with:

    cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release \
      -DNCNN_SOURCE=/path/to/pinned/ncnn -DCMAKE_POLICY_VERSION_MINIMUM=3.5
    cmake --build build -j 4

For a Windows cross-build use a MinGW x86_64 toolchain file and Windows
Vulkan import library. Set OpenMP_gomp_LIBRARY to the static libgomp.a;
-static and -municode are already enabled for the executable. Verify PE
imports: only vulkan-1.dll, KERNEL32.dll and msvcrt.dll. No CUDA runtime or
additional GCC DLL is required. Copy the executable to tools and regenerate
app/stream_release.json SHA-256 before packaging.

CLI arguments: width height scale tile gpu workers param_path bin_path.
GPU -1 chooses a discrete device when available. workers 0 chooses 1 or 2
according to available Vulkan heap budget; explicit values 1–4 are capped by
compute queue count, low heap budget and the RGB memory allowance. Model
weights are shared; in-flight frames include completed-but-not-written frames
so out-of-order inference cannot grow the reorder buffer without bound.
At least one full raw AI frame must fit; huge frames can exceed the nominal
384 MiB queue allowance. Tile size controls GPU working memory separately.

stderr reports READY (GPU, actual workers, memory budget, slots), FRAME and
DONE. stdout carries raw pixels only. Cancellation kills all three children;
partial output lives in a temporary directory and is never published.

AI model load/file errors return nonzero. The application verifies both the
engine SHA-256 and original installed model files before starting a job.

Tests: test_upscale.py, test_upscale_stream.py and test_upscale_ui.py. Run
real-model tests with Vulkan; software Lavapipe can be used on CI. The official
model ZIP is downloaded separately. Tests on Linux do not establish Windows
GPU throughput or driver compatibility.
