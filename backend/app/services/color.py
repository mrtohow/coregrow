"""Colour science for Sony S-Log3 / S-Gamut3(.Cine) to Rec.709.

The transform is computed from Sony's published formulas (S-Log3 / S-Gamut3 technical
summary), not from a guessed LUT:

    S-Log3 code value -> scene linear  ->  exposure / white balance in linear light
    -> S-Gamut3(.Cine) to Rec.709 primaries (3x3 via CIE XYZ, D65)
    -> filmic tone map -> Rec.709 OETF

The result is written as a .cube 3D LUT and applied with FFmpeg's `lut3d` (tetrahedral).
It is only applied to clips whose input profile is known (from camera metadata, a Sony
sidecar XML, or explicit owner confirmation). Unknown footage is never transformed.
"""
import hashlib
import math
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

Matrix = List[List[float]]

# Input profiles this pipeline understands.
PROFILES = {
    "slog3_sgamut3cine": "Sony S-Log3 / S-Gamut3.Cine",
    "slog3_sgamut3": "Sony S-Log3 / S-Gamut3",
    "rec709": "Rec.709 (display-referred)",
    "hlg": "HLG / Rec.2020 (needs owner-supplied LUT)",
    "unknown": "Unknown — confirm before grading",
}
LOG_PROFILES = {"slog3_sgamut3cine", "slog3_sgamut3"}

SGAMUT3CINE_TO_XYZ: Matrix = [
    [0.599083920, 0.248925516, 0.102446490],
    [0.215075820, 0.885068502, -0.100144322],
    [-0.032065849, -0.027658391, 1.148781596],
]
SGAMUT3_TO_XYZ: Matrix = [
    [0.706482713, 0.128801049, 0.115172164],
    [0.270979670, 0.786606411, -0.057586082],
    [-0.009677845, 0.004600037, 1.094135558],
]
XYZ_TO_REC709: Matrix = [
    [3.2409699419, -1.5373831776, -0.4986107603],
    [-0.9692436363, 1.8759675015, 0.0415550574],
    [0.0556300797, -0.2039769589, 1.0569715142],
]

SLOG3_STOP = 261.5 * math.log10(2.0) / 1023.0  # code-value change per stop above the toe (~0.0769)


def matmul(a: Matrix, b: Matrix) -> Matrix:
    return [[sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3)] for i in range(3)]


def apply(m: Matrix, v: Sequence[float]) -> Tuple[float, float, float]:
    return tuple(m[i][0] * v[0] + m[i][1] * v[1] + m[i][2] * v[2] for i in range(3))  # type: ignore


def gamut_matrix(profile: str) -> Matrix:
    src = SGAMUT3CINE_TO_XYZ if profile == "slog3_sgamut3cine" else SGAMUT3_TO_XYZ
    return matmul(XYZ_TO_REC709, src)


def slog3_to_linear(y: float) -> float:
    """Sony S-Log3 inverse OETF. y is normalised 0..1 full-range code value."""
    if y >= 171.2102946929 / 1023.0:
        return (10.0 ** ((y * 1023.0 - 420.0) / 261.5)) * (0.18 + 0.01) - 0.01
    return (y * 1023.0 - 95.0) * 0.01125 / (171.2102946929 - 95.0)


def linear_to_slog3(x: float) -> float:
    if x >= 0.01125:
        return (420.0 + math.log10((x + 0.01) / (0.18 + 0.01)) * 261.5) / 1023.0
    return (x * (171.2102946929 - 95.0) / 0.01125 + 95.0) / 1023.0


def rec709_oetf(l: float) -> float:
    l = min(max(l, 0.0), 1.0)
    return 4.5 * l if l < 0.018 else 1.099 * (l ** 0.45) - 0.099


def tone_map(x: float, white: float = 6.0) -> float:
    """Extended Reinhard shoulder. Mid grey 0.18 -> ~0.17 scene, so it stays near 41% IRE after OETF;
    highlights roll off smoothly up to `white` (≈ +5 stops over mid grey) instead of hard clipping."""
    if x <= 0:
        return 0.0
    return x * (1.0 + x / (white * white)) / (1.0 + x) * 1.12


def kelvin_to_gains(temp_shift: float, tint: float) -> Tuple[float, float, float]:
    """Simple linear-light white-balance gains. temp_shift in -100..100 (warmer = +), tint -100..100 (magenta = +)."""
    t = temp_shift / 100.0
    g = tint / 100.0
    r_gain = 1.0 + 0.25 * t
    b_gain = 1.0 - 0.25 * t
    g_gain = 1.0 - 0.15 * g
    norm = (r_gain + g_gain + b_gain) / 3.0
    return r_gain / norm, g_gain / norm, b_gain / norm


def transform_pixel(rgb: Sequence[float], profile: str, exposure_stops: float = 0.0,
                    wb: Tuple[float, float, float] = (1.0, 1.0, 1.0), m: Optional[Matrix] = None) -> Tuple[float, float, float]:
    m = m or gamut_matrix(profile)
    # FFmpeg expands limited-range (64-940) YUV to full-range RGB before lut3d. Sony's S-Log3
    # formula is defined on 10-bit code values, so map back: CV = 64 + r * 876.
    lin = [slog3_to_linear((64.0 + c * 876.0) / 1023.0) for c in rgb]
    gain = 2.0 ** exposure_stops
    lin = [lin[i] * gain * wb[i] for i in range(3)]
    out = apply(m, lin)
    return tuple(rec709_oetf(tone_map(max(c, 0.0))) for c in out)  # type: ignore


def write_cube(path: str, profile: str, exposure_stops: float = 0.0, temp: float = 0.0, tint: float = 0.0,
               size: int = 33) -> str:
    if profile not in LOG_PROFILES:
        raise ValueError(f"Log transform requested for non-log profile '{profile}'")
    m = gamut_matrix(profile)
    wb = kelvin_to_gains(temp, tint)
    lines = [f'TITLE "Coregrow {PROFILES[profile]} to Rec.709"', f"LUT_3D_SIZE {size}",
             "DOMAIN_MIN 0.0 0.0 0.0", "DOMAIN_MAX 1.0 1.0 1.0"]
    step = 1.0 / (size - 1)
    for b in range(size):  # .cube order: red changes fastest
        for g in range(size):
            for r in range(size):
                o = transform_pixel((r * step, g * step, b * step), profile, exposure_stops, wb, m)
                lines.append(f"{o[0]:.6f} {o[1]:.6f} {o[2]:.6f}")
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text("\n".join(lines) + "\n")
    return path


def cached_cube(work_dir: str, profile: str, exposure: float, temp: float, tint: float) -> str:
    key = hashlib.sha1(f"{profile}:{exposure:.3f}:{temp:.2f}:{tint:.2f}:v1".encode()).hexdigest()[:16]
    path = Path(work_dir) / "luts" / f"{key}.cube"
    if not path.exists():
        write_cube(str(path), profile, exposure, temp, tint)
    return str(path)


def parse_cube_header(text: str) -> Dict[str, object]:
    """Validate an imported .cube LUT before it is stored in the brand/LUT library."""
    size = None
    count = 0
    for line in text.splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        if s.upper().startswith("LUT_3D_SIZE"):
            size = int(s.split()[1])
        elif s[0].isdigit() or s[0] in "-.":
            parts = s.split()
            if len(parts) != 3:
                raise ValueError("Malformed LUT data row")
            count += 1
    if not size:
        raise ValueError("Only 3D .cube LUTs are supported (missing LUT_3D_SIZE)")
    if count != size ** 3:
        raise ValueError(f"LUT has {count} rows, expected {size ** 3}")
    return {"size": size, "rows": count}


def wheel_channels(wheels: Dict) -> Optional[Dict[str, Tuple[float, float, float, float]]]:
    """Lift / gamma / gain / offset wheels -> per channel (lift, gain, exponent, offset), or None when neutral.

    out = clip( clip(in * (gain - lift) + lift) ^ exponent + offset )
    Lift moves black, gain moves white, gamma bends the middle, offset shifts everything.
    The preview applies the same formula with SVG transfer functions, so both match.
    """
    if not wheels:
        return None
    w = {k: wheels.get(k) or {} for k in ("lift", "gamma", "gain", "offset")}
    if not any(abs(float(v or 0)) > 1e-4 for x in w.values() for v in x.values()):
        return None
    out = {}
    for ch in ("r", "g", "b"):
        amt = {k: float(w[k].get("y", 0) or 0) + float(w[k].get(ch, 0) or 0) for k in w}
        lift = max(-1.0, min(1.0, 0.5 * amt["lift"]))
        gain = max(0.0, min(4.0, 1.0 + amt["gain"]))
        exponent = 2.0 ** -max(-2.0, min(2.0, amt["gamma"]))
        offset = max(-1.0, min(1.0, 0.5 * amt["offset"]))
        out[ch] = (lift, gain, exponent, offset)
    return out


def wheels_filter(wheels: Dict) -> Optional[str]:
    ch = wheel_channels(wheels)
    if not ch:
        return None
    expr = {}
    for c, (lift, gain, exponent, offset) in ch.items():
        expr[c] = (f"'clip(pow(clip(val/maxval*{gain - lift:.6f}+{lift:.6f}\\,0\\,1)\\,{exponent:.6f})+{offset:.6f}\\,0\\,1)*maxval'")
    return f"format=gbrp16le,lutrgb=r={expr['r']}:g={expr['g']}:b={expr['b']}"


def grade_filters(grade: Dict[str, float]) -> List[str]:
    """Display-referred adjustments applied after the input transform (all non-destructive)."""
    f: List[str] = []
    wf = wheels_filter(grade.get("wheels") or {})
    if wf:
        f.append(wf)
    contrast = float(grade.get("contrast", 0))      # -100..100
    saturation = float(grade.get("saturation", 0))  # -100..100
    highlights = float(grade.get("highlights", 0))  # -100..100
    shadows = float(grade.get("shadows", 0))        # -100..100
    skin = float(grade.get("skin_tone", 0))         # -100..100 (warms/cools the orange vector)
    gamma = float(grade.get("gamma", 1.0) or 1.0)    # 0.2..5
    if contrast or saturation:
        f.append(f"eq=contrast={1 + contrast / 200:.3f}:saturation={1 + saturation / 100:.3f}")
    if abs(gamma - 1.0) > 1e-3:
        f.append(f"eq=gamma={gamma:.3f}")
    if highlights or shadows:
        sh = 0.25 + shadows / 400.0
        hi = 0.75 + highlights / 400.0
        f.append(f"curves=all='0/0 0.25/{sh:.3f} 0.75/{hi:.3f} 1/1'")
    if skin:
        f.append(f"colorbalance=rm={skin / 400:.3f}:gm={skin / 1000:.3f}:bm={-skin / 400:.3f}")
    return f
