"""Local hardware: detection, live monitoring and verified hardware acceleration.

This module runs inside the processing agent, i.e. the Coregrow API/worker process on the machine
that does the work. When PROCESSING_LOCATION=local that is the owner's own computer, so the browser
UI gets real local GPU/CPU/RAM figures through it (a web page alone cannot read local hardware).

Platform support
* macOS   — GPU via `system_profiler SPDisplaysDataType`, live GPU load via IOAccelerator
            statistics (`ioreg`, no admin rights); acceleration via VideoToolbox.
* Windows — GPU via `Get-CimInstance Win32_VideoController` (PowerShell); NVIDIA live stats via
            `nvidia-smi`; acceleration via NVENC/CUDA (NVIDIA), AMF + D3D11VA (AMD), QSV (Intel).
* Linux   — `nvidia-smi` / `lspci`; NVENC/CUDA, QSV, VAAPI.

Nothing is assumed: an encoder or decoder is only used after a tiny real test encode/decode
succeeds on this machine (FFmpeg builds often list encoders the hardware cannot run).
"""
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import threading
import time
from typing import Any, Dict, List, Optional

from app.config import get_settings

try:
    import psutil
except ImportError:  # pragma: no cover - psutil is in requirements
    psutil = None

_LOCK = threading.Lock()
_STATIC: Optional[Dict[str, Any]] = None
_ACCEL: Optional[Dict[str, Any]] = None


def _run(cmd: List[str], timeout: int = 15) -> str:
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.stdout if r.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def _vendor(name: str) -> str:
    n = name.lower()
    if "nvidia" in n or "geforce" in n or "quadro" in n or "rtx" in n:
        return "NVIDIA"
    if "amd" in n or "radeon" in n or "ati " in n:
        return "AMD"
    if "intel" in n or "iris" in n or "uhd graphics" in n or "arc" in n:
        return "Intel"
    if "apple" in n:
        return "Apple"
    return "Unknown"


def _mb(text: str) -> Optional[int]:
    m = re.search(r"([\d.]+)\s*(GB|MB)", text or "", re.I)
    if not m:
        return None
    v = float(m.group(1))
    return int(v * 1024 if m.group(2).upper() == "GB" else v)


# --------------------------------------------------------------------------- GPU detection
def _nvidia_smi(fields: str) -> List[List[str]]:
    exe = shutil.which("nvidia-smi")
    if not exe:
        return []
    out = _run([exe, f"--query-gpu={fields}", "--format=csv,noheader,nounits"], timeout=10)
    return [[x.strip() for x in line.split(",")] for line in out.strip().splitlines() if line.strip()]


def _gpus_macos() -> List[Dict[str, Any]]:
    out = _run(["system_profiler", "SPDisplaysDataType", "-json"], timeout=30)
    gpus = []
    try:
        items = json.loads(out).get("SPDisplaysDataType", []) if out else []
    except ValueError:
        items = []
    for it in items:
        name = it.get("sppci_model") or it.get("_name", "GPU")
        name = name.replace("kHW_", "").replace("Item", "")
        vram = _mb(it.get("_spdisplays_vram") or it.get("spdisplays_vram") or "")
        shared = _mb(it.get("spdisplays_vram_shared") or "")
        vendor = _vendor(f"{name} {it.get('spdisplays_vendor', '')}")
        gpus.append({
            "name": re.sub(r"(?<=[a-z])(?=[A-Z])", " ", name) if " " not in name else name,
            "vendor": vendor, "vram_mb": vram or shared,
            "memory_type": "shared (unified/system)" if (shared and not vram) or vendor in ("Intel", "Apple") else "dedicated",
            "metal": (it.get("spdisplays_mtlgpufamilysupport") or "").replace("spdisplays_", "") or None,
            "cores": it.get("sppci_cores"),
        })
    return gpus


def _gpus_windows() -> List[Dict[str, Any]]:
    ps = ("Get-CimInstance Win32_VideoController | Select-Object Name,AdapterCompatibility,AdapterRAM,DriverVersion "
          "| ConvertTo-Json -Compress")
    out = _run(["powershell", "-NoProfile", "-Command", ps], timeout=30)
    try:
        data = json.loads(out) if out else []
    except ValueError:
        data = []
    if isinstance(data, dict):
        data = [data]
    gpus = []
    for it in data:
        name = it.get("Name") or "GPU"
        ram = it.get("AdapterRAM")
        gpus.append({"name": name, "vendor": _vendor(f"{name} {it.get('AdapterCompatibility', '')}"),
                     # AdapterRAM is a 32-bit field (caps at 4 GB); nvidia-smi below corrects NVIDIA cards
                     "vram_mb": int(ram / 1024**2) if isinstance(ram, (int, float)) and ram > 0 else None,
                     "memory_type": "dedicated", "driver": it.get("DriverVersion")})
    return gpus


def _gpus_linux() -> List[Dict[str, Any]]:
    gpus = []
    out = _run(["lspci"], timeout=10)
    for line in out.splitlines():
        if re.search(r"VGA|3D controller|Display controller", line):
            name = line.split(":", 2)[-1].strip()
            gpus.append({"name": name, "vendor": _vendor(name), "vram_mb": None, "memory_type": "unknown"})
    return gpus


def detect_gpus() -> List[Dict[str, Any]]:
    system = platform.system()
    if system == "Darwin":
        gpus = _gpus_macos()
    elif system == "Windows":
        gpus = _gpus_windows()
    else:
        gpus = _gpus_linux()
    # NVIDIA: nvidia-smi is authoritative for name and VRAM on every OS
    nv = _nvidia_smi("name,memory.total,driver_version")
    if nv:
        gpus = [g for g in gpus if g["vendor"] != "NVIDIA"]
        for row in nv:
            name, mem, drv = (row + ["", "", ""])[:3]
            gpus.append({"name": name, "vendor": "NVIDIA", "vram_mb": int(float(mem)) if mem else None,
                         "memory_type": "dedicated", "driver": drv, "cuda": True})
    return gpus


# --------------------------------------------------------------------------- live metrics
def gpu_metrics() -> List[Dict[str, Any]]:
    """Live GPU utilisation / memory / temperature where the OS exposes them without admin rights."""
    nv = _nvidia_smi("name,utilization.gpu,memory.used,memory.total,temperature.gpu,utilization.encoder,utilization.decoder")
    if nv:
        res = []
        for row in nv:
            row = (row + [""] * 7)[:7]

            def num(x):
                try:
                    return float(x)
                except ValueError:
                    return None
            res.append({"name": row[0], "utilization_percent": num(row[1]), "vram_used_mb": num(row[2]),
                        "vram_total_mb": num(row[3]), "temperature_c": num(row[4]),
                        "encoder_percent": num(row[5]), "decoder_percent": num(row[6]), "source": "nvidia-smi"})
        return res
    if platform.system() == "Darwin":
        out = _run(["ioreg", "-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"], timeout=10)
        res = []
        for block in re.findall(r'"PerformanceStatistics" = \{([^}]*)\}', out):
            stats = dict(re.findall(r'"([^"]+)"=(\d+)', block))
            units = [int(v) for k, v in stats.items() if re.match(r"Device Unit \d+ Utilization %", k)]
            util = max(units) if units else stats.get("Device Utilization %")
            used = stats.get("inUseVidMemoryBytes")
            sys_used = stats.get("inUseSysMemoryBytes")
            res.append({
                "utilization_percent": min(100.0, float(util)) if util is not None else None,
                "vram_used_mb": round(int(used) / 1024**2) if used and int(used) > 0 else None,
                "shared_memory_used_mb": round(int(sys_used) / 1024**2) if sys_used else None,
                "temperature_c": None,  # macOS only exposes GPU temperature to admin tools (powermetrics)
                "source": "IOAccelerator",
            })
        return res
    return []


def _cpu_temp() -> Optional[float]:
    if psutil is None or not hasattr(psutil, "sensors_temperatures"):
        return None  # macOS / Windows: not exposed without admin or vendor tools
    try:
        temps = psutil.sensors_temperatures() or {}
    except Exception:
        return None
    for key in ("coretemp", "k10temp", "cpu_thermal", "acpitz"):
        if temps.get(key):
            return float(temps[key][0].current)
    return None


def disk_usage() -> List[Dict[str, Any]]:
    s = get_settings()
    seen, out = set(), []
    for label, path in (("Working files", s.work_dir), ("Media storage", s.storage_local_root if s.storage_backend == "local" else None)):
        if not path:
            continue
        p = os.path.abspath(path)
        os.makedirs(p, exist_ok=True)
        try:
            du = shutil.disk_usage(p)
        except OSError:
            continue
        dev = os.stat(p).st_dev
        if dev in seen:
            out[-1]["label"] += f" + {label.lower()}"
            continue
        seen.add(dev)
        out.append({"label": label, "path": p, "total_bytes": du.total, "used_bytes": du.used, "free_bytes": du.free,
                    "percent": round(du.used / du.total * 100, 1)})
    return out


def static_info(refresh: bool = False) -> Dict[str, Any]:
    """Slow-changing facts (GPU model, VRAM, CPU, RAM size). Cached."""
    global _STATIC
    with _LOCK:
        if _STATIC is None or refresh:
            vm = psutil.virtual_memory() if psutil else None
            cpu_name = platform.processor() or platform.machine()
            if platform.system() == "Darwin":
                cpu_name = _run(["sysctl", "-n", "machdep.cpu.brand_string"]).strip() or cpu_name
            elif platform.system() == "Windows":
                cpu_name = _run(["powershell", "-NoProfile", "-Command", "(Get-CimInstance Win32_Processor).Name"]).strip() or cpu_name
            _STATIC = {
                "hostname": socket.gethostname(),
                "agent_name": get_settings().agent_name or socket.gethostname(),
                "os": f"{platform.system()} {platform.release()}", "platform": platform.system(),
                "arch": platform.machine(), "cpu": cpu_name,
                "cpu_cores": psutil.cpu_count(logical=False) if psutil else os.cpu_count(),
                "cpu_threads": psutil.cpu_count() if psutil else os.cpu_count(),
                "ram_total_bytes": vm.total if vm else None,
                "gpus": detect_gpus(),
                "location": get_settings().processing_location,
            }
        return _STATIC


def live_metrics() -> Dict[str, Any]:
    if psutil is None:
        return {"available": False, "reason": "psutil is not installed"}
    vm = psutil.virtual_memory()
    proc = psutil.Process()
    return {
        "available": True, "timestamp": time.time(),
        "cpu_percent": psutil.cpu_percent(interval=None),
        "cpu_per_core": psutil.cpu_percent(interval=None, percpu=True),
        "cpu_temperature_c": _cpu_temp(),
        "ram_total_bytes": vm.total, "ram_used_bytes": vm.total - vm.available, "ram_available_bytes": vm.available,
        "ram_percent": vm.percent,
        "app_memory_bytes": proc.memory_info().rss + sum(_safe_rss(c) for c in proc.children(recursive=True)),
        "gpus": gpu_metrics(), "disks": disk_usage(),
    }


def _safe_rss(p) -> int:
    try:
        return p.memory_info().rss
    except Exception:
        return 0


if psutil is not None:  # prime the CPU counters so the first reading is meaningful
    psutil.cpu_percent(interval=None)
    psutil.cpu_percent(interval=None, percpu=True)


# --------------------------------------------------------------------------- acceleration
# Encoder candidates per vendor, best first. Each must pass a real test encode before use.
ENCODER_ORDER = {
    "NVIDIA": ["nvenc"], "AMD": ["amf"], "Intel": ["qsv", "vaapi"], "Apple": ["videotoolbox"], "Unknown": [],
}
DECODERS = {"nvenc": "cuda", "amf": "d3d11va", "qsv": "qsv", "vaapi": "vaapi", "videotoolbox": "videotoolbox"}


def _try_encode(enc: str) -> bool:
    ff = get_settings().ffmpeg_path
    extra = ["-vf", "format=nv12,hwupload", "-vaapi_device", "/dev/dri/renderD128"] if enc.endswith("_vaapi") else ["-pix_fmt", "yuv420p"]
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25:duration=0.4",
           *extra, "-c:v", enc, "-b:v", "2M", "-f", "null", "-"]
    try:
        return subprocess.run(cmd, capture_output=True, timeout=40).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _try_decode(hwaccel: str) -> bool:
    """Decode a freshly made H.264 sample with the hardware decoder (frames copied back to RAM)."""
    ff = get_settings().ffmpeg_path
    tmp = os.path.join(get_settings().work_dir, "hwtest")
    os.makedirs(tmp, exist_ok=True)
    sample = os.path.join(tmp, "sample.mp4")
    if not os.path.exists(sample):
        subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                        "testsrc2=size=1280x720:rate=25:duration=0.5", "-pix_fmt", "yuv420p", "-c:v", "libx264", sample],
                       capture_output=True, timeout=60)
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-hwaccel", hwaccel, "-i", sample, "-f", "null", "-"]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=40)
        return r.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def acceleration(refresh: bool = False) -> Dict[str, Any]:
    """Which hardware encoders/decoders actually work here, and the method that will be used."""
    global _ACCEL
    with _LOCK:
        if _ACCEL is not None and not refresh:
            return _ACCEL
    ff = get_settings().ffmpeg_path
    listed_enc = _run([ff, "-hide_banner", "-encoders"])
    listed_hw = _run([ff, "-hide_banner", "-hwaccels"])
    hwaccels = [l.strip() for l in listed_hw.splitlines()[1:] if l.strip()]
    gpus = static_info()["gpus"]
    vendors = [g["vendor"] for g in gpus] or ["Unknown"]
    if platform.system() == "Darwin":
        vendors = ["Apple"] + vendors  # VideoToolbox drives Intel, AMD and Apple GPUs on macOS
    families: List[str] = []
    for v in vendors:
        for fam in ENCODER_ORDER.get(v, []):
            if fam not in families:
                families.append(fam)
    encoders: Dict[str, Dict[str, bool]] = {}
    for fam in families:
        for codec in ("h264", "hevc"):
            name = f"{codec}_{fam}"
            if re.search(rf"\b{name}\b", listed_enc):
                encoders.setdefault(fam, {})[codec] = _try_encode(name)
    if re.search(r"\bprores_videotoolbox\b", listed_enc) and "videotoolbox" in families:
        encoders.setdefault("videotoolbox", {})["prores"] = _try_encode("prores_videotoolbox")
    decoders = {}
    for fam in families:
        hw = DECODERS.get(fam)
        if hw and hw in hwaccels and hw not in decoders:
            decoders[hw] = _try_decode(hw)
    working = [f for f in families if any(encoders.get(f, {}).values())]
    best = working[0] if working else None
    result = {
        "ffmpeg_hwaccels": hwaccels,
        "encoders": encoders,
        "decoders": decoders,
        "method": best or "software",
        "decoder": next((h for h, ok in decoders.items() if ok), None),
        "description": _describe(best, decoders),
        "tested_at": time.time(),
    }
    with _LOCK:
        _ACCEL = result
    return result


def _describe(fam: Optional[str], decoders: Dict[str, bool]) -> str:
    names = {"nvenc": "NVIDIA NVENC (CUDA decode)", "amf": "AMD AMF", "qsv": "Intel Quick Sync", "vaapi": "VA-API",
             "videotoolbox": "Apple VideoToolbox"}
    if not fam:
        return "Software (CPU) encoding — no working hardware encoder was found on this machine"
    dec = [h for h, ok in decoders.items() if ok]
    return f"{names[fam]} hardware encoding" + (f", {dec[0]} hardware decoding" if dec else ", software decoding")


def hw_encoder(codec: str, allow_gpu: bool) -> Optional[str]:
    """The verified hardware encoder for `codec`, or None for software."""
    if not allow_gpu:
        return None
    a = acceleration()
    fam = a["method"]
    if fam == "software":
        return None
    if a["encoders"].get(fam, {}).get(codec):
        return f"{codec}_{fam}"
    for f, codecs in a["encoders"].items():  # another vendor's encoder may support this codec
        if codecs.get(codec):
            return f"{codec}_{f}"
    return None


def hw_decoder(allow: bool) -> Optional[str]:
    return acceleration()["decoder"] if allow else None


# --------------------------------------------------------------------------- memory management
def render_memory_budget(width: int, height: int, n_inputs: int, limit_percent: int) -> Dict[str, Any]:
    """Estimate the RAM a render needs and decide threads, or refuse before the machine runs out.

    The estimate: decoded frames in flight per input (FFmpeg keeps a small queue per stream) at
    8 bytes/pixel in the 10-bit 4:4:4+alpha compositing format, plus the encoder's lookahead and a
    fixed process overhead. Calibrated against measured peak RSS of real renders (see tests).
    """
    s = get_settings()
    vm = psutil.virtual_memory() if psutil else None
    threads_total = (psutil.cpu_count() if psutil else os.cpu_count()) or 2
    frame = width * height * 8  # yuva444p10 working format
    need = int(300 * 1024**2 + n_inputs * frame * 4 + width * height * 1.5 * 60)  # + encoder lookahead
    if vm is None:
        return {"ok": True, "need_bytes": need, "threads": 0, "limit_bytes": None, "reason": "memory unknown"}
    limit = int(vm.total * max(20, min(limit_percent, 95)) / 100)
    free_after = vm.available - need
    threads = threads_total
    if need > limit or free_after < s.render_min_free_mb * 1024**2:
        # fewer threads = fewer frames in flight; try halving before refusing
        threads = max(2, threads_total // 2)
        need = int(need * 0.75)
        free_after = vm.available - need
    ok = need <= limit and free_after >= s.render_min_free_mb * 1024**2
    reason = None
    if not ok:
        reason = (f"Not enough free memory to render safely: needs about {need / 1024**3:.1f} GB, "
                  f"{vm.available / 1024**3:.1f} GB is free and the limit is {limit / 1024**3:.1f} GB "
                  f"({limit_percent}% of RAM). Close other applications, raise the memory limit in "
                  f"Hardware settings, or export at a lower resolution.")
    return {"ok": ok, "need_bytes": need, "limit_bytes": limit, "available_bytes": vm.available,
            "threads": threads if threads != threads_total else 0, "reason": reason}


def process_tree_rss(pid: int) -> int:
    if psutil is None:
        return 0
    try:
        p = psutil.Process(pid)
        return p.memory_info().rss + sum(_safe_rss(c) for c in p.children(recursive=True))
    except Exception:
        return 0


def snapshot() -> Dict[str, Any]:
    info = static_info()
    return {**info, "metrics": live_metrics(), "acceleration": acceleration()}
