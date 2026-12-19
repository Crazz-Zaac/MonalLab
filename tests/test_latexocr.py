"""Local equation OCR (#64): RapidLaTeXOCR, loaded in-process on first use.

The real engine and its 180 MB of weights are not installed in CI, so the
engine is replaced by a fake with the same call signature
(``engine(image_bytes) -> (latex, seconds)``). What is tested is everything
around it: that the model is never downloaded implicitly, that downloads are
verified, the clean-up and runaway guard, the result cache, and the behaviour
when the optional extra is absent.
"""
from __future__ import annotations

import hashlib
import io
import json
import sys
import threading
import types
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from monallab.llm import latexocr
from monallab.schemas import Highlight, Paper, load_sidecar, save_sidecar

PIL = pytest.importorskip("PIL")
pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402
from PIL import Image  # noqa: E402

from monallab.core.project import Project  # noqa: E402
from monallab.web import create_app  # noqa: E402


def _png(w: int = 120, h: int = 40) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (w, h), "white").save(buf, format="PNG")
    return buf.getvalue()


PNG = _png()


class FakeEngine:
    """Stands in for rapid_latex_ocr.LaTeXOCR: returns queued answers."""

    def __init__(self, *answers: str):
        self.answers = list(answers) or ["x^2"]
        self.sizes: list[tuple[int, int]] = []

    def __call__(self, data: bytes):
        self.sizes.append(Image.open(io.BytesIO(data)).size)
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        return answer, 0.01


@pytest.fixture
def installed(monkeypatch, tmp_path):
    """Pretend the extra and the model are installed; no real engine loads."""
    monkeypatch.setattr(latexocr, "engine_installed", lambda: True)
    monkeypatch.setattr(latexocr, "missing_models", lambda directory=None: [])
    monkeypatch.setattr("monallab.config.MATH_MODEL_DIR", str(tmp_path / "models"))
    monkeypatch.setattr(latexocr, "_engine", None)

    def use(engine):
        monkeypatch.setattr(latexocr, "_load_engine", lambda: engine)
        return engine

    return use


@pytest.fixture
def no_network(monkeypatch):
    def refuse(*a, **k):
        raise AssertionError("recognition must not touch the network")

    monkeypatch.setattr("urllib.request.urlopen", refuse)


# --- clean-up and the runaway guard ------------------------------------------


@pytest.mark.parametrize(("raw", "want"), [
    ("\\frac{a}{b}", "\\frac{a}{b}"),
    ("$$ x^2 + y^2 = z^2 $$", "x^2 + y^2 = z^2"),
    ("$x = 1$", "x = 1"),
    (r"\[ E = mc^2 \]", "E = mc^2"),
    (r"\( a \)", "a"),
    ("```latex\n\\sum_{i=1}^n i\n```", "\\sum_{i=1}^n i"),
    ("a +\n  b", "a + b"),
    ("  \\alpha  ", "\\alpha"),
    ("$$a$ + $b$$", "a$ + $b"),
    # Two inline expressions are not one wrapped expression.
    ("$a$ + $b$", "$a$ + $b$"),
    # Spacing the model appends after the last symbol is dropped...
    (r"\sum_{i=1}^{n}i=\frac{n(n+1)}{2}\quad\quad{\mathrm{~}}",
     r"\sum_{i=1}^{n}i=\frac{n(n+1)}{2}"),
    (r"\frac{\sqrt{\pi}}{2}\,", r"\frac{\sqrt{\pi}}{2}"),
    # The printed equation number is the paper's, not the expression's (seen
    # for real on a crop of "Attention Is All You Need")...
    (r"\mathrm{softmax}(x)V\qquad\qquad(1)", r"\mathrm{softmax}(x)V"),
    (r"a=b \quad (2.1a)", "a=b"),
    (r"a=b \qquad (A.1)", "a=b"),
    # ...but a bracketed term with no spacing before it is maths.
    (r"f(1)", r"f(1)"),
    (r"x^{2}+(3)", r"x^{2}+(3)"),
    (r"x^{2} + (3)", r"x^{2} + (3)"),
    # ...and punctuation is the paper's, and stays.
    (r"x=1\,.", r"x=1\,."),
    ("", ""),
])
def test_clean_latex(raw, want):
    assert latexocr.clean_latex(raw) == want


def test_a_dollar_sign_in_real_maths_is_not_mistaken_for_a_wrapper():
    assert latexocr.clean_latex(r"\$5 \times 10^3") == r"\$5 \times 10^3"


@pytest.mark.parametrize(("latex", "bad"), [
    (r"\frac{QK^{T}}{\sqrt{d_{k}}}", False),
    (r"\begin{pmatrix}1&0\\0&1\end{pmatrix}", False),
    # Seen for real: filler until the length limit.
    (r"(1)\;1\;.\;" + r"\;" * 40, True),
    ("x" * (latexocr.MAX_SEQ_LEN * 3), True),
])
def test_looks_degenerate(latex, bad):
    assert latexocr.looks_degenerate(latex) is bad


# --- recognition -------------------------------------------------------------


def test_recognition_returns_clean_latex_without_any_network(installed, no_network):
    installed(FakeEngine("$$E=mc^{2}$$"))

    out = latexocr.to_latex(PNG)

    assert out["latex"] == "E=mc^{2}"
    assert out["warning"] == ""
    assert out["seconds"] >= 0


def test_a_runaway_answer_is_retried_on_a_smaller_crop(installed):
    engine = installed(FakeEngine(r"x" + r"(1)\;1." * 10, r"\alpha+\beta"))

    out = latexocr.to_latex(_png(200, 60))

    assert out["latex"] == r"\alpha+\beta" and out["warning"] == ""
    assert engine.sizes == [(200, 60), (140, 42)]


def test_two_runaway_answers_are_returned_with_a_warning_not_dropped(installed):
    installed(FakeEngine(r"a" + r"(1)\;1." * 10, r"b" + r"(2)\;2." * 9))

    out = latexocr.to_latex(PNG)

    assert out["warning"], "the user is told to check it"
    assert out["latex"].startswith("b"), "the shorter of the two is kept"


def test_an_engine_failure_is_an_error_not_a_crash(installed):
    installed(FakeEngine(ValueError("EncoderDecoder meets error")))

    with pytest.raises(latexocr.LatexOcrError, match="could not read"):
        latexocr.to_latex(PNG)


def test_an_empty_answer_is_an_error_not_an_empty_highlight(installed):
    installed(FakeEngine("  $$  $$ "))

    with pytest.raises(latexocr.LatexOcrError, match="no equation"):
        latexocr.to_latex(PNG)


def test_not_an_image_is_refused_before_the_engine_runs(installed):
    engine = installed(FakeEngine("x"))

    with pytest.raises(latexocr.LatexOcrError, match="not a readable image"):
        latexocr.to_latex(b"\x89PNG but not really")
    assert engine.sizes == []


def test_an_oversized_image_is_refused(installed):
    installed(FakeEngine("x"))

    with pytest.raises(latexocr.LatexOcrError, match="limit"):
        latexocr.to_latex(b"x" * (latexocr.MAX_IMAGE_BYTES + 1))


def test_without_the_extra_it_is_unavailable_with_the_install_command(monkeypatch):
    monkeypatch.setattr(latexocr, "engine_installed", lambda: False)

    with pytest.raises(latexocr.LatexOcrUnavailable, match=r"monallab\[math\]"):
        latexocr.to_latex(PNG)
    st = latexocr.status()
    assert st["available"] is False and st["engine_installed"] is False


def test_without_the_model_it_says_to_download_it(monkeypatch, tmp_path):
    monkeypatch.setattr(latexocr, "engine_installed", lambda: True)
    monkeypatch.setattr("monallab.config.MATH_MODEL_DIR", str(tmp_path / "empty"))

    st = latexocr.status()

    assert st["available"] is False and st["models_present"] is False
    assert "monal math download" in st["detail"]


def test_the_engine_is_given_explicit_paths_so_it_never_downloads(monkeypatch, tmp_path):
    """RapidLaTeXOCR downloads any file whose path is None. We pass all four."""
    files = {"image_resizer.onnx": b"r", "encoder.onnx": b"ee", "decoder.onnx": b"ddd",
             "tokenizer.json": b"{}"}
    for name, data in files.items():
        (tmp_path / name).write_bytes(data)
    monkeypatch.setattr(latexocr, "MODEL_FILES",
                        {n: (hashlib.sha256(d).hexdigest(), len(d)) for n, d in files.items()})
    monkeypatch.setattr("monallab.config.MATH_MODEL_DIR", str(tmp_path))
    monkeypatch.setattr(latexocr, "engine_installed", lambda: True)
    monkeypatch.setattr(latexocr, "_engine", None)
    seen = {}

    class LaTeXOCR:
        def __init__(self, **kwargs):
            seen.update(kwargs)

    monkeypatch.setitem(sys.modules, "rapid_latex_ocr", types.SimpleNamespace(LaTeXOCR=LaTeXOCR))

    latexocr._load_engine()

    for key in ("image_resizer_path", "encoder_path", "decoder_path", "tokenizer_json"):
        assert seen[key] is not None and seen[key].exists(), key
    assert f"max_seq_len: {latexocr.MAX_SEQ_LEN}" in seen["config_path"].read_text()


# --- model download ----------------------------------------------------------


class _Files(BaseHTTPRequestHandler):
    payloads: dict[str, bytes] = {}

    def do_GET(self):  # noqa: N802
        data = self.payloads.get(self.path.rsplit("/", 1)[-1])
        if data is None:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


@pytest.fixture
def file_server():
    srv = HTTPServer(("127.0.0.1", 0), _Files)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def _pin(monkeypatch, files: dict[str, bytes]) -> None:
    monkeypatch.setattr(latexocr, "MODEL_FILES",
                        {n: (hashlib.sha256(d).hexdigest(), len(d)) for n, d in files.items()})


def test_download_verifies_and_installs_each_file(monkeypatch, tmp_path, file_server):
    files = {"encoder.onnx": b"weights" * 100, "tokenizer.json": b'{"v": 1}'}
    _pin(monkeypatch, files)
    _Files.payloads = files

    got = latexocr.download_models(tmp_path, base_url=file_server)

    assert sorted(got) == sorted(files)
    assert all((tmp_path / n).read_bytes() == d for n, d in files.items())
    assert latexocr.missing_models(tmp_path) == []
    # Present files are not fetched again.
    assert latexocr.download_models(tmp_path, base_url=file_server) == []


def test_a_tampered_file_is_refused_and_leaves_nothing_behind(monkeypatch, tmp_path, file_server):
    _pin(monkeypatch, {"encoder.onnx": b"the real weights"})
    _Files.payloads = {"encoder.onnx": b"something  else"}  # wrong bytes

    with pytest.raises(latexocr.LatexOcrError, match="checksum"):
        latexocr.download_models(tmp_path, base_url=file_server)
    assert list(tmp_path.iterdir()) == [], "no half-installed or temp file"


def test_an_error_page_is_not_saved_as_a_model(monkeypatch, tmp_path, file_server):
    _pin(monkeypatch, {"decoder.onnx": b"weights"})
    _Files.payloads = {}  # 404

    with pytest.raises(latexocr.LatexOcrError, match="could not download"):
        latexocr.download_models(tmp_path, base_url=file_server)
    assert list(tmp_path.iterdir()) == []


def test_a_file_larger_than_pinned_is_cut_off(monkeypatch, tmp_path, file_server):
    _pin(monkeypatch, {"decoder.onnx": b"small"})
    _Files.payloads = {"decoder.onnx": b"small" + b"x" * 200_000}

    with pytest.raises(latexocr.LatexOcrError, match="larger"):
        latexocr.download_models(tmp_path, base_url=file_server)
    assert list(tmp_path.iterdir()) == []


# --- storage -----------------------------------------------------------------


def test_latex_and_its_source_survive_a_round_trip(tmp_path):
    sidecar = tmp_path / "eq2020.json"
    save_sidecar(Paper(paper_id="eq2020", highlights=[
        Highlight(id="h1", text="E = mc^2", page=3, latex="E = mc^{2}", latex_source="arxiv"),
    ]), sidecar)

    (back,) = load_sidecar(sidecar).highlights
    assert (back.latex, back.latex_source) == ("E = mc^{2}", "arxiv")


def test_a_sidecar_written_before_this_feature_still_loads(tmp_path):
    sidecar = tmp_path / "old2019.json"
    sidecar.write_text(json.dumps({
        "paper_id": "old2019", "schema_version": 1,
        "highlights": [{"id": "h1", "text": "a passage", "page": 2}],
    }), encoding="utf-8")

    (old,) = load_sidecar(sidecar).highlights
    assert (old.latex, old.latex_source) == ("", "")


# --- the HTTP routes ---------------------------------------------------------


def _client(tmp_path):
    proj = Project(tmp_path)
    proj.init()
    save_sidecar(Paper(paper_id="eq2020", title="Equations"), proj.open_access / "eq2020.json")
    (proj.open_access / "eq2020.pdf").write_bytes(b"%PDF-1.4 stand-in")
    return proj, TestClient(create_app(proj))


def _b64(data: bytes = PNG) -> str:
    import base64

    return base64.b64encode(data).decode()


REGION = {"page": 3, "bbox": {"x": 0.2, "y": 0.4, "w": 0.5, "h": 0.05}}


def test_the_ocr_route_accepts_a_data_url(tmp_path, installed, no_network):
    installed(FakeEngine(r"\frac{a}{b}"))
    _proj, client = _client(tmp_path)

    r = client.post("/api/papers/eq2020/equations/ocr",
                    json={"image": "data:image/png;base64," + _b64()})

    assert r.status_code == 200
    body = r.json()
    assert (body["source"], body["latex"], body["cached"]) == ("ocr", r"\frac{a}{b}", False)


def test_a_region_is_recognised_once_then_served_from_the_cache(tmp_path, installed):
    engine = installed(FakeEngine("x^2"))
    proj, client = _client(tmp_path)

    first = client.post("/api/papers/eq2020/equations/ocr", json={"image": _b64(), **REGION})
    again = client.post("/api/papers/eq2020/equations/ocr", json={"image": _b64(), **REGION})

    assert first.json()["cached"] is False and again.json()["cached"] is True
    assert again.json()["latex"] == "x^2"
    assert len(engine.sizes) == 1, "the engine ran once"
    assert (proj.root / ".monal" / "equations" / "eq2020.ocr.json").exists()


def test_the_cache_is_dropped_when_the_pdf_changes(tmp_path, installed):
    import os

    engine = installed(FakeEngine("x^2"))
    proj, client = _client(tmp_path)
    client.post("/api/papers/eq2020/equations/ocr", json={"image": _b64(), **REGION})

    pdf = proj.open_access / "eq2020.pdf"
    st = pdf.stat()
    os.utime(pdf, ns=(st.st_atime_ns, st.st_mtime_ns + 10**9))  # e.g. a new arXiv version
    client.post("/api/papers/eq2020/equations/ocr", json={"image": _b64(), **REGION})

    assert len(engine.sizes) == 2


def test_the_ocr_route_says_503_when_the_extra_is_not_installed(tmp_path, monkeypatch):
    monkeypatch.setattr(latexocr, "engine_installed", lambda: False)
    _proj, client = _client(tmp_path)

    r = client.post("/api/papers/eq2020/equations/ocr", json={"image": _b64()})

    assert r.status_code == 503, "off, not broken: the UI reports it differently"
    assert "monallab[math]" in r.json()["detail"]


def test_an_unreadable_region_is_422(tmp_path, installed):
    installed(FakeEngine("   "))
    _proj, client = _client(tmp_path)

    r = client.post("/api/papers/eq2020/equations/ocr", json={"image": _b64()})

    assert r.status_code == 422


def test_bad_base64_is_rejected_before_the_engine_runs(tmp_path, installed):
    engine = installed(FakeEngine("x"))
    _proj, client = _client(tmp_path)

    r = client.post("/api/papers/eq2020/equations/ocr", json={"image": "not base64 at all!!"})

    assert r.status_code == 400 and engine.sizes == []


def test_status_route_reports_the_feature_as_off(tmp_path, monkeypatch):
    monkeypatch.setattr(latexocr, "engine_installed", lambda: False)
    _proj, client = _client(tmp_path)

    body = client.get("/api/latex/status").json()

    assert body["available"] is False and "monallab[math]" in body["detail"]


def test_an_equation_highlight_records_where_its_latex_came_from(tmp_path):
    proj, client = _client(tmp_path)

    hid = client.post("/api/papers/eq2020/highlights", json={
        "text": "E = mc2", "page": 3, "latex": "E = mc^{2}  ", "latex_source": "ocr",
        "rects": [{"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.1}],
    }).json()["id"]

    stored = load_sidecar(proj.open_access / "eq2020.json").highlights[0]
    assert (stored.latex, stored.latex_source) == ("E = mc^{2}", "ocr")

    # Correcting the LaTeX makes it the user's: it no longer claims to be OCR.
    fixed = client.patch(f"/api/papers/eq2020/highlights/{hid}", json={"latex": "E = mc^2"})
    assert fixed.json()["latex"] == "E = mc^2" and fixed.json()["latex_source"] == "manual"


def test_latex_without_a_stated_source_is_manual(tmp_path):
    proj, client = _client(tmp_path)

    client.post("/api/papers/eq2020/highlights", json={"text": "E", "latex": "E = mc^2"})

    assert load_sidecar(proj.open_access / "eq2020.json").highlights[0].latex_source == "manual"


def test_an_unknown_latex_source_is_rejected(tmp_path):
    _proj, client = _client(tmp_path)

    r = client.post("/api/papers/eq2020/highlights",
                    json={"text": "E", "latex": "x", "latex_source": "guessed"})

    assert r.status_code == 400


def test_clearing_the_latex_clears_its_source(tmp_path):
    proj, client = _client(tmp_path)
    hid = client.post("/api/papers/eq2020/highlights",
                      json={"text": "E", "latex": "x", "latex_source": "arxiv"}).json()["id"]

    client.patch(f"/api/papers/eq2020/highlights/{hid}", json={"latex": ""})

    h = load_sidecar(proj.open_access / "eq2020.json").highlights[0]
    assert (h.latex, h.latex_source) == ("", "")


def test_patching_only_the_note_leaves_the_latex_alone(tmp_path):
    proj, client = _client(tmp_path)
    hid = client.post("/api/papers/eq2020/highlights",
                      json={"text": "E", "latex": "E = mc^2", "latex_source": "arxiv"}).json()["id"]

    client.patch(f"/api/papers/eq2020/highlights/{hid}", json={"note": "check this"})

    stored = load_sidecar(proj.open_access / "eq2020.json").highlights[0]
    assert (stored.latex, stored.latex_source, stored.note) == ("E = mc^2", "arxiv", "check this")


def test_the_latex_reaches_the_reader(tmp_path):
    _proj, client = _client(tmp_path)
    client.post("/api/papers/eq2020/highlights",
                json={"text": "E", "latex": "E = mc^2", "latex_source": "arxiv"})

    (served,) = client.get("/api/papers/eq2020").json()["highlights"]

    assert (served["latex"], served["latex_source"]) == ("E = mc^2", "arxiv")
