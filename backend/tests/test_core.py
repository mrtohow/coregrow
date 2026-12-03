"""Unit tests: security, colour science, project format, export planning, AI plan validation."""
import math

import pytest

from app.agents import workforce
from app.security import CredentialVault, create_access_token, decode_access_token, hash_password, verify_password
from app.services import cgproj, color, render
from app.services.cgproj import CgProj, ClipDoc, ClipProps, ExportSettings, TimelineDoc, TrackDoc, Transform, TransitionDoc


# --------------------------------------------------------------------------- security
def test_password_hashing_and_policy():
    h = hash_password("a-very-long-passphrase")
    assert verify_password("a-very-long-passphrase", h)
    assert not verify_password("wrong-passphrase-123", h)
    with pytest.raises(ValueError):
        hash_password("short")


def test_tokens_and_vault():
    t = create_access_token("u1", "owner", "s1")
    assert decode_access_token(t)["sub"] == "u1"
    assert decode_access_token(t + "x") is None
    v = CredentialVault()
    ct = v.encrypt({"access_token": "secret"})
    assert "secret" not in ct and v.decrypt(ct)["access_token"] == "secret"


# --------------------------------------------------------------------------- colour science
def test_slog3_round_trip_and_mid_grey():
    # Sony spec: 18% grey = code value 420/1023
    assert abs(color.linear_to_slog3(0.18) * 1023 - 420) < 0.01
    for x in (0.0, 0.01, 0.18, 0.9, 4.0):
        assert abs(color.slog3_to_linear(color.linear_to_slog3(x)) - x) < 1e-6


def test_one_stop_in_slog3():
    # away from the toe offset (+0.01) one stop is a constant ~0.077 code-value step
    a, b = color.linear_to_slog3(1.8), color.linear_to_slog3(3.6)
    assert abs((b - a) - color.SLOG3_STOP) < 0.001


def test_gamut_matrix_preserves_white():
    for prof in ("slog3_sgamut3cine", "slog3_sgamut3"):
        out = color.apply(color.gamut_matrix(prof), (1.0, 1.0, 1.0))
        assert all(abs(c - 1.0) < 0.003 for c in out), out


def test_mid_grey_lands_near_41_ire_in_rec709():
    # Limited-range input: S-Log3 grey code 420 -> normalised RGB as FFmpeg presents it
    r = (420 - 64) / 876
    out = color.transform_pixel((r, r, r), "slog3_sgamut3cine")
    assert 0.36 < out[0] < 0.46 and abs(out[0] - out[2]) < 0.01


def test_exposure_offset_brightens():
    r = (420 - 64) / 876
    base = color.transform_pixel((r, r, r), "slog3_sgamut3cine")[1]
    up = color.transform_pixel((r, r, r), "slog3_sgamut3cine", exposure_stops=1)[1]
    assert up > base + 0.05


def test_lut_refuses_non_log_and_validates(tmp_path):
    with pytest.raises(ValueError):
        color.write_cube(str(tmp_path / "x.cube"), "rec709")
    p = color.write_cube(str(tmp_path / "s.cube"), "slog3_sgamut3cine", size=9)
    assert color.parse_cube_header(open(p).read())["size"] == 9
    with pytest.raises(ValueError):
        color.parse_cube_header("LUT_3D_SIZE 2\n0 0 0\n")


# --------------------------------------------------------------------------- project format
def _media(w, h, fps="25/1", dur=10.0, profile="rec709"):
    return {"filename": f"{w}x{h}.mp4", "width": w, "height": h, "fps": fps, "duration_s": dur, "color_profile": profile,
            "kind": "video", "video_codec": "h264"}


def _doc(media_w=3840, media_h=2160, res="3840x2160", aspect="16:9", fit="fit", allow=False):
    return CgProj(project={"name": "T"}, timeline=TimelineDoc(width=3840, height=2160, fps="25/1"),
                  media={"m": _media(media_w, media_h)},
                  tracks=[TrackDoc(kind="video", clips=[ClipDoc(media_id="m", start=0, out_point=5,
                                                                props=ClipProps(transform=Transform(fit=fit)))])],
                  export=ExportSettings(resolution=res, aspect=aspect, allow_upscale=allow))


def test_overlap_validation_and_transitions():
    a = ClipDoc(id="a", media_id="m", start=0, out_point=4)
    b = ClipDoc(id="b", media_id="m", start=3.5, out_point=4)
    with pytest.raises(ValueError):
        TrackDoc(kind="video", clips=[a, b])
    TrackDoc(kind="video", clips=[a, b], transitions=[TransitionDoc(from_clip="a", to_clip="b", duration=0.5)])
    with pytest.raises(ValueError):
        ClipDoc(media_id="m", start=0, in_point=3, out_point=2)
    with pytest.raises(ValueError):
        TransitionDoc(from_clip="a", to_clip="b", type="star_wipe")


def test_cgproj_round_trip_json():
    d = _doc()
    again = CgProj(**d.model_dump())
    assert again == d and again.format == "cgproj"


# --------------------------------------------------------------------------- resolution honesty
def test_native_4k_from_4k_source():
    p = render.plan_export(_doc())
    assert p["native_4k"] and not p["upscaled"] and p["width"] == 3840 and p["label"].endswith("native 4K UHD")


def test_hd_source_refuses_silent_4k():
    with pytest.raises(render.PlanError) as e:
        render.plan_export(_doc(1920, 1080))
    assert "1920x1080" in str(e.value)


def test_hd_source_exports_hd_without_upscale():
    p = render.plan_export(_doc(1920, 1080, res="1920x1080"))
    assert not p["upscaled"] and (p["width"], p["height"]) == (1920, 1080)


def test_explicit_upscale_is_labelled():
    p = render.plan_export(_doc(1920, 1080, allow=True))
    assert p["upscaled"] and not p["native_4k"] and "UPSCALED" in p["label"]


def test_vertical_crop_from_4k_is_not_native_4k():
    # 9:16 2160x3840 filled from a 16:9 4K source needs 1.78x enlargement
    with pytest.raises(render.PlanError):
        render.plan_export(_doc(res="3840x2160", aspect="9:16", fit="fill"))
    p = render.plan_export(_doc(res="1280x720", aspect="9:16", fit="fill"))
    assert (p["width"], p["height"]) == (720, 1280) and not p["upscaled"]


def test_size_estimate_scales_with_resolution():
    p4 = render.plan_export(_doc())
    phd = render.plan_export(_doc(res="1920x1080"))
    assert p4["estimated_size_bytes"] > 2 * phd["estimated_size_bytes"] > 0


def test_passthrough_only_for_untouched_single_clip():
    d = _doc()
    d.media["m"]["duration_s"] = 5.0
    assert render.plan_export(d)["passthrough"]
    d.tracks[0].clips[0].props.grade.contrast = 10
    assert not render.plan_export(d)["passthrough"]


def test_keyframe_expression():
    e = render._kf_expr([{"t": 0, "v": 0}, {"t": 2, "v": 1}], "t", 0)
    t = 1.0  # noqa: F841
    py = e.replace("if(", "_if(").replace("lt(", "_lt(")
    val = eval(py, {"_if": lambda c, a, b: a if c else b, "_lt": lambda a, b: a < b, "t": 1.0})
    assert math.isclose(val, 0.5)


# --------------------------------------------------------------------------- AI orchestration
def test_plan_validation_drops_unknown_and_orders():
    plan = workforce.validate_plan({"steps": [
        {"key": "s2", "agent": "strategist", "action": "video_ideas", "depends_on": ["s1"]},
        {"key": "s1", "agent": "research", "action": "trending_topics", "depends_on": []},
        {"key": "s3", "agent": "publisher", "action": "publish_now", "depends_on": []},
    ]})
    assert [s["key"] for s in plan["steps"]] == ["s1", "s2"]
    assert any("publish_now" in w for w in plan["warnings"])


def test_plan_rejects_cycles():
    with pytest.raises(ValueError):
        workforce.validate_plan({"steps": [
            {"key": "a", "agent": "research", "action": "trending_topics", "depends_on": ["b"]},
            {"key": "b", "agent": "strategist", "action": "video_ideas", "depends_on": ["a"]}]})


def test_no_agent_can_publish():
    actions = {a for acts in workforce.AGENTS.values() for a in acts}
    assert not any("publish" in a and a != "prepare_posts" for a in actions)


def test_fit_fill_and_stretch_framing_in_the_export_graph(tmp_path):
    """720p landscape footage in a 720x1280 vertical sequence: fit = bars, fill = cover (crop), stretch = exact frame."""
    def scale_for(fit):
        d = _doc(1280, 720, res="1280x720", aspect="9:16", fit=fit, allow=True)
        plan = render.plan_export(d)
        assert (plan["width"], plan["height"]) == (720, 1280)
        args = render.build_command(d, {"m": "/x/in.mp4"}, plan, str(tmp_path / "o.mp4"), str(tmp_path))
        graph = open(args[args.index("-/filter_complex") + 1]).read()
        import re
        return re.search(r"scale=(\d+):(\d+):flags", graph).groups()
    assert scale_for("fit") == ("720", "406")
    assert scale_for("fill") == ("2276", "1280")
    assert scale_for("stretch") == ("720", "1280")


def test_openai_errors_are_explained_plainly():
    from app.agents.llm import explain
    no_credit = explain(RuntimeError("Error code: 429 - {'error': {'message': 'You have no credits remaining.', 'type': 'insufficient_quota', 'code': 'credit_balance_exhausted'}}"))
    assert "no credit" in no_credit and "Billing" in no_credit and "key itself is fine" in no_credit
    assert "rejected the API key" in explain(RuntimeError("Error code: 401 - invalid_api_key"))
    assert "rate limit" in explain(RuntimeError("Error code: 429 - rate_limit_exceeded"))


def test_ai_model_choice_is_limited_to_known_models():
    from app.services import appkeys
    assert appkeys.validate("openai_model", "gpt-5-mini") == "gpt-5-mini"
    assert [m["id"] for m in appkeys.MODELS] == ["gpt-5", "gpt-5-mini", "gpt-5-nano"]
    with pytest.raises(ValueError):
        appkeys.validate("openai_model", "gpt-4o; rm -rf /")


def test_title_font_choice_falls_back_safely(tmp_path):
    """Each editor font maps to a font file when installed; an unknown name uses the default bold sans."""
    from pathlib import Path
    from app.services import render
    assert render._font_arg("No Such Font") == render._font_arg("Inter")
    for name, files in render.FONT_FILES.items():
        arg = render._font_arg(name)
        assert arg.startswith("fontfile=") or arg == "font='Sans'"
        if any(Path(f).exists() for f in files):
            assert Path(next(f for f in files if Path(f).exists())).name.replace(":", "\\:") in arg


def test_design_skin_retouch_and_font_styles():
    """Soft skin / retouch smooth skin-tone areas only; fonts resolve by family and style."""
    import io
    import random
    from PIL import Image, ImageDraw, ImageFilter, ImageStat
    from app.services import design, fonts

    random.seed(3)
    img = Image.new("RGB", (800, 600), (40, 60, 110))
    d = ImageDraw.Draw(img)
    d.ellipse([200, 100, 600, 550], fill=(224, 172, 140))
    for _ in range(200):
        x, y = random.randint(260, 540), random.randint(160, 500)
        d.ellipse([x - 3, y - 3, x + 3, y + 3], fill=(200, 140, 115))
    img = img.filter(ImageFilter.GaussianBlur(0.6))
    skin, bg = (330, 330, 470, 470), (10, 10, 150, 80)
    sd = lambda im, b: sum(ImageStat.Stat(im.crop(b)).stddev)
    out = design._soft_skin(design._retouch_skin(img, 80), 60)
    assert sd(out, skin) < sd(img, skin) * 0.6          # blemishes reduced
    assert sd(out, bg) == sd(img, bg) == 0              # background untouched
    # through the renderer, as an image layer effect
    buf = io.BytesIO(); img.save(buf, "PNG")
    spec = {"width": 800, "height": 600, "layers": [{"type": "image", "ref": "p", "x": 0, "y": 0, "w": 800, "h": 600,
                                                    "filters": {"soft_skin": 50, "retouch": 50}},
                                                   {"type": "text", "text": "Hi", "x": 10, "y": 10, "size": 40,
                                                    "font": "No Such Font", "font_style": "Italic"}]}
    assert design.render(spec, {"p": buf.getvalue()})[:4] == b"\x89PNG"
    # fonts: listing shape, and resolve falls back sensibly
    for f in fonts.listing():
        assert f["family"] and f["category"] and f["styles"]
        path, idx = fonts.resolve(f["family"], "Definitely Not A Style")
        assert path and idx >= 0
    assert fonts.resolve("No Such Font") is None


def test_animated_titles_are_drawn_and_moved(tmp_path):
    """Titles: a still image when nothing changes shape, frames for pop/typewriter; slides move in timeline time."""
    from app.services import titles
    from app.services.cgproj import TextStyle
    st = TextStyle(size=80, box=True, sub="Founder", anim_in="slide_right", anim_out="fade", anim_duration=0.5)
    args, x, y, w, h = titles.write_inputs(st, "Jane Doe", 1920, 1080, 0, 0, 4.0, 0.5, tmp_path, "a")
    assert args[:2] == ["-loop", "1"] and w > 100 and h > 50 and 0 <= y < 1080
    ex = titles.anim_exprs(st, 2.0, 6.0, 1920, 1080, x, y)
    assert ex["x"].startswith(str(x)) and "-153.6*" in ex["x"] and ex["y"].startswith(str(y))
    assert [f.split("=")[1].split(":")[0] for f in titles.fades(st, ClipProps(), 4.0, 0.5)] == ["t", "t"]

    pop = TextStyle(size=80, anim_in="pop", anim_out="zoom_out", anim_duration=0.4)
    args, *_ = titles.write_inputs(pop, "Hello", 1280, 720, 0, 0, 3.0, 0.4, tmp_path, "b", fps=25)
    assert args[:4] == ["-f", "concat", "-safe", "0"]
    listing = open(args[-1]).read()
    assert listing.count("duration") >= 20 and len(list(tmp_path.glob("b_*.png"))) > 5

    typed = TextStyle(anim_in="typewriter", anim_duration=1.0)
    titles.write_inputs(typed, "Typing", 1280, 720, 0, 0, 3.0, 1.0, tmp_path, "c", fps=10)
    assert len(list(tmp_path.glob("c_*.png"))) == len("Typing") + 1  # one frame per letter and the empty start


def test_pro_tools_in_the_export_graph(tmp_path):
    """New transitions, rotation / size / opacity keyframes, freeze, reverse, green screen and loudness reach FFmpeg."""
    from app.services.cgproj import EffectDoc, Keyframe, Marker
    med = {"kind": "video", "width": 1920, "height": 1080, "fps": "25/1", "duration_s": 10, "color_profile": "rec709"}
    a = ClipDoc(id="a", media_id="m", start=0, out_point=4, props=ClipProps(
        transform=Transform(rotation=10),
        keyframes={"scale": [Keyframe(t=0, v=0.5), Keyframe(t=2, v=1.2)], "opacity": [Keyframe(t=0, v=0), Keyframe(t=1, v=1)]}))
    b = ClipDoc(id="b", media_id="m", start=3, in_point=2, out_point=6, props=ClipProps(reverse=True),
                effects=[EffectDoc(type="chroma_key", params={"color": "#00B140"})])
    c = ClipDoc(id="c", media_id="m", start=6.4, in_point=9.5, out_point=11.5, props=ClipProps(freeze=True))
    track = TrackDoc(kind="video", clips=[a, b, c], transitions=[
        TransitionDoc(from_clip="a", to_clip="b", type="whip_left", duration=1),
        TransitionDoc(from_clip="b", to_clip="c", type="circle_open", duration=0.6)])
    d = CgProj(project={"name": "T"}, timeline=TimelineDoc(width=1920, height=1080, fps="25/1"), media={"m": med},
               tracks=[track, TrackDoc(kind="audio", clips=[ClipDoc(media_id="m", start=0, out_point=3, props=ClipProps(reverse=True))])],
               markers=[Marker(t=1, label="x")], export=ExportSettings(loudness="youtube", allow_upscale=True))
    plan = render.plan_export(d)
    assert plan["max_scale"] >= 1.2  # the biggest scale keyframe counts for the upscale check
    args = render.build_command(d, {"m": "/x/in.mp4"}, plan, str(tmp_path / "o.mp4"), str(tmp_path))
    g = open(args[args.index("-/filter_complex") + 1]).read()
    for needle in ("rotate=a=", "eval=frame", "sendcmd=f=", "chromakey=color=0x00B140", "reverse,", "areverse",
                   "loop=loop=", "avgblur=sizeX=40", "hypot(X-W/2,Y-H/2)", "loudnorm=I=-14"):
        assert needle in g, needle
    assert "1920*(1-" in g and "-1920*" in g  # whip: next clip arrives from the right, this one leaves left
    assert not render.can_passthrough(d, 1920, 1080, "25/1")
    with pytest.raises(ValueError):
        ClipProps(keyframes={"spin": [Keyframe(t=0, v=1)]}) and ClipDoc(media_id="m", start=0, out_point=1, props=ClipProps(keyframes={"spin": [Keyframe(t=0, v=1)]}))
    with pytest.raises(ValueError):
        TransitionDoc(from_clip="a", to_clip="b", type="spin_cube")
    assert CgProj(**d.model_dump()).markers[0].label == "x"


def test_speed_ramp_length_and_export_graph(tmp_path):
    """A speed ramp sets the clip's length and becomes a piecewise setpts + stepped atempo in the export."""
    from app.services.cgproj import RampPoint, ramp_steps
    ramp = [RampPoint(at=0, speed=1), RampPoint(at=0.5, speed=4), RampPoint(at=1, speed=4)]
    c = ClipDoc(id="r", media_id="m", start=0, out_point=8, props=ClipProps(ramp=ramp))
    steps = ramp_steps(ramp, 8)
    assert steps[0][0] == 0 and abs(steps[-1][1] - 8) < 1e-9 and len(steps) == 9
    assert all(1 <= v <= 4 for _, _, v in steps)
    assert 1 + 1 < c.duration < 4 + 1  # 4 s ramping 1x->4x, then 4 s at 4x = 1 s
    assert abs(c.avg_speed * c.duration - 8) < 1e-9
    assert ClipDoc(media_id="m", start=0, out_point=8, props=ClipProps(ramp=[RampPoint(at=0.3, speed=2)])).duration == 8  # one point is not a ramp
    med = {"kind": "video", "width": 1920, "height": 1080, "fps": "25/1", "duration_s": 10, "color_profile": "rec709"}
    a = ClipDoc(media_id="m", start=0, out_point=8, link="L", props=ClipProps(ramp=ramp))
    d = CgProj(project={"name": "T"}, timeline=TimelineDoc(width=1920, height=1080, fps="25/1"), media={"m": med},
               tracks=[TrackDoc(kind="video", clips=[c]), TrackDoc(kind="audio", clips=[a])])
    plan = render.plan_export(d)
    args = render.build_command(d, {"m": "/x/in.mp4"}, plan, str(tmp_path / "o.mp4"), str(tmp_path))
    g = open(args[args.index("-/filter_complex") + 1]).read()
    assert "setpts='(if(lt((T-STARTT)," in g and "asplit=9" in g and "concat=n=9:v=0:a=1" in g
    assert "atempo=2.0" in g  # 4x needs two chained atempo
    with pytest.raises(ValueError):
        ClipDoc(media_id="m", start=0, out_point=8, props=ClipProps(ramp=[RampPoint(at=i / 161, speed=1) for i in range(161)]))
