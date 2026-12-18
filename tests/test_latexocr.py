"""Local LaTeX OCR for equation highlights (#64).

The real model (pix2tex) is gigabytes of torch and is not installed here or in
CI, so what is tested is everything around it: the wire protocol, which is
checked against a stub server over a real socket, the normalisation of what a
model returns, and the behaviour when no server is running.

The protocol was taken from pix2tex 0.1.4's own api/app.py: `GET /` is a health
check and `POST /predict/` takes a multipart upload under the field name
"file", returning the expression as a JSON string.
"""
from __future__ import annotations

import email
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from monallab.llm import latexocr
from monallab.schemas import Highlight, Paper, load_sidecar, save_sidecar

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.core.project import Project  # noqa: E402
from monallab.web import create_app  # noqa: E402

PNG = b"\x89PNG\r\n\x1a\n" + b"pretend this is a cropped equation"


class _Stub(BaseHTTPRequestHandler):
    """Stands in for pix2tex's API server. Behaviour comes from the class attrs."""

    latex = "\\frac{a}{b}"
    predict_status = 200
    health_status = 200
    received: list[dict] = []

    def log_message(self, *_args):   # keep the test output clean
        pass

    def do_GET(self):               # noqa: N802 — BaseHTTPRequestHandler's naming
        self._send(self.health_status, json.dumps(
            {"message": "OK", "status-code": 200, "data": {}}).encode())

    def do_POST(self):              # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        # Parse the upload with the stdlib's own parser rather than trusting
        # our encoder's word for it.
        raw = b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + body
        parsed = email.message_from_bytes(raw)
        parts = [p for p in parsed.walk() if not p.is_multipart()]
        type(self).received.append({
            "path": self.path,
            "parts": [{
                "name": p.get_param("name", header="content-disposition"),
                "filename": p.get_filename(),
                "content_type": p.get_content_type(),
                "data": p.get_payload(decode=True),
            } for p in parts],
        })
        if self.predict_status != 200:
            self._send(self.predict_status, b'{"detail":"model exploded"}')
            return
        self._send(200, json.dumps(self.latex).encode())

    def _send(self, status, payload):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


@pytest.fixture
def ocr_server():
    """A stub OCR server on a real loopback port; yields its URL."""
    _Stub.received = []
    _Stub.latex = "\\frac{a}{b}"
    _Stub.predict_status = 200
    _Stub.health_status = 200
    server = HTTPServer(("127.0.0.1", 0), _Stub)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _unused_url() -> str:
    """A port nothing is listening on, for the "not installed" path."""
    import socket

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    return f"http://127.0.0.1:{port}"


# --- the wire protocol --------------------------------------------------------


def test_the_image_is_posted_the_way_pix2tex_expects(ocr_server):
    got = latexocr.to_latex(PNG, url=ocr_server, filename="eq.png")

    assert got == "\\frac{a}{b}"
    (call,) = _Stub.received
    assert call["path"] == "/predict/", "pix2tex serves prediction at /predict/"
    (part,) = call["parts"]
    assert part["name"] == "file", "the field name pix2tex reads"
    assert part["filename"] == "eq.png"
    assert part["content_type"] == "image/png"
    assert part["data"] == PNG, "the bytes survive the encoding intact"


def test_a_hostile_filename_cannot_break_out_of_the_header(ocr_server):
    """The filename lands inside a header, so quotes and CRLFs must not survive."""
    latexocr.to_latex(PNG, url=ocr_server, filename='a"\r\nX-Evil: 1\r\n\r\nb.png')

    (call,) = _Stub.received
    (part,) = call["parts"]
    assert part["filename"] == 'a___X-Evil__1____b.png', "quote and both CRLFs replaced"
    # One part, with its bytes intact: proof the injected CRLFs did not split
    # the body into extra headers or parts.
    assert part["data"] == PNG


def test_a_server_error_is_reported_not_swallowed(ocr_server):
    _Stub.predict_status = 500

    with pytest.raises(latexocr.LatexOcrError) as e:
        latexocr.to_latex(PNG, url=ocr_server)

    assert "500" in str(e.value)
    assert not isinstance(e.value, latexocr.LatexOcrUnavailable), (
        "a server that answered is broken, not absent"
    )


def test_an_empty_answer_is_an_error_not_an_empty_highlight(ocr_server):
    _Stub.latex = "   "

    with pytest.raises(latexocr.LatexOcrError, match="no equation"):
        latexocr.to_latex(PNG, url=ocr_server)


def test_an_oversized_image_is_refused_before_it_is_sent(ocr_server):
    with pytest.raises(latexocr.LatexOcrError, match="over the"):
        latexocr.to_latex(b"x" * (latexocr.MAX_IMAGE_BYTES + 1), url=ocr_server)

    assert _Stub.received == [], "nothing should have been uploaded"


# --- the feature being off ------------------------------------------------------


def test_no_server_means_unavailable_with_the_command_to_start_one():
    url = _unused_url()

    with pytest.raises(latexocr.LatexOcrUnavailable) as e:
        latexocr.to_latex(PNG, url=url)

    assert "pix2tex[api]" in str(e.value), "say how to turn it on"
    assert url in str(e.value)


def test_status_answers_rather_than_raising(ocr_server):
    assert latexocr.status(url=ocr_server)["available"] is True

    off = latexocr.status(url=_unused_url(), timeout=1.0)
    assert off["available"] is False
    assert "pix2tex" in off["detail"]
    assert off["url"].startswith("http://127.0.0.1:"), "report which server was tried"


# --- normalising what a model returns ---------------------------------------------


@pytest.mark.parametrize(("raw", "want"), [
    ("\\frac{a}{b}", "\\frac{a}{b}"),
    ("$$ x^2 + y^2 = z^2 $$", "x^2 + y^2 = z^2"),
    ("$x = 1$", "x = 1"),
    (r"\[ E = mc^2 \]", "E = mc^2"),
    (r"\( a \)", "a"),
    ("```latex\n\\sum_{i=1}^n i\n```", "\\sum_{i=1}^n i"),
    ("a +\n  b", "a + b"),
    ("  \\alpha  ", "\\alpha"),
    # Only one layer comes off, and a lone delimiter inside is left alone.
    ("$$a$ + $b$$", "a$ + $b"),
    ("", ""),
])
def test_clean_latex(raw, want):
    assert latexocr.clean_latex(raw) == want


def test_a_dollar_sign_in_real_maths_is_not_mistaken_for_a_wrapper():
    # \$ is an escaped dollar; stripping the outer pair would corrupt it.
    assert latexocr.clean_latex(r"\$5 \times 10^3") == r"\$5 \times 10^3"


# --- storage ----------------------------------------------------------------------


def test_latex_is_stored_on_the_highlight_and_survives_a_round_trip(tmp_path):
    sidecar = tmp_path / "eq2020.json"
    paper = Paper(paper_id="eq2020", highlights=[
        Highlight(id="h1", text="E = mc^2", page=3, latex="E = mc^{2}",
                  rects=[{"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.1}]),
    ])
    save_sidecar(paper, sidecar)

    (back,) = load_sidecar(sidecar).highlights
    assert back.latex == "E = mc^{2}"


def test_a_sidecar_written_before_this_feature_still_loads(tmp_path):
    sidecar = tmp_path / "old2019.json"
    sidecar.write_text(json.dumps({
        "paper_id": "old2019", "schema_version": 1,
        "highlights": [{"id": "h1", "text": "a passage", "page": 2}],
    }), encoding="utf-8")

    (old,) = load_sidecar(sidecar).highlights
    assert old.latex == "", "additive and defaulted, so nothing migrates"


# --- the HTTP routes ----------------------------------------------------------------


def _client(tmp_path):
    proj = Project(tmp_path)
    proj.init()
    save_sidecar(Paper(paper_id="eq2020", title="Equations"),
                 proj.open_access / "eq2020.json")
    return proj, TestClient(create_app(proj))


def test_the_ocr_route_accepts_a_data_url(tmp_path, ocr_server, monkeypatch):
    import base64

    monkeypatch.setattr("monallab.config.LATEX_OCR_URL", ocr_server)
    _proj, client = _client(tmp_path)

    r = client.post("/api/latex/ocr", json={
        "image": "data:image/png;base64," + base64.b64encode(PNG).decode(),
    })

    assert r.status_code == 200 and r.json() == {"latex": "\\frac{a}{b}"}
    assert _Stub.received[0]["parts"][0]["data"] == PNG


def test_the_ocr_route_says_503_when_the_model_is_not_installed(tmp_path, monkeypatch):
    import base64

    monkeypatch.setattr("monallab.config.LATEX_OCR_URL", _unused_url())
    _proj, client = _client(tmp_path)

    r = client.post("/api/latex/ocr",
                    json={"image": base64.b64encode(PNG).decode()})

    assert r.status_code == 503, "off, not broken — the UI reports it differently"
    assert "pix2tex[api]" in r.json()["detail"]


def test_bad_base64_is_rejected_before_any_request(tmp_path, ocr_server, monkeypatch):
    monkeypatch.setattr("monallab.config.LATEX_OCR_URL", ocr_server)
    _proj, client = _client(tmp_path)

    r = client.post("/api/latex/ocr", json={"image": "not base64 at all!!"})

    assert r.status_code == 400
    assert _Stub.received == []


def test_status_route_reports_the_feature_as_off(tmp_path, monkeypatch):
    monkeypatch.setattr("monallab.config.LATEX_OCR_URL", _unused_url())
    _proj, client = _client(tmp_path)

    body = client.get("/api/latex/status").json()

    assert body["available"] is False
    assert "pix2tex" in body["detail"]


def test_an_equation_highlight_can_be_saved_then_corrected(tmp_path):
    proj, client = _client(tmp_path)

    created = client.post("/api/papers/eq2020/highlights", json={
        "text": "E = mc2", "page": 3, "latex": "E = mc^{2}  ",
        "rects": [{"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.1}], "tags": ["equation"],
    })
    assert created.status_code == 200
    hid = created.json()["id"]

    stored = load_sidecar(proj.open_access / "eq2020.json").highlights[0]
    assert stored.latex == "E = mc^{2}", "trimmed on the way in"

    fixed = client.patch(f"/api/papers/eq2020/highlights/{hid}",
                         json={"latex": "E = mc^2"})
    assert fixed.status_code == 200 and fixed.json()["latex"] == "E = mc^2"
    assert load_sidecar(proj.open_access / "eq2020.json").highlights[0].latex == "E = mc^2"


def test_patching_only_the_note_leaves_the_latex_alone(tmp_path):
    proj, client = _client(tmp_path)
    hid = client.post("/api/papers/eq2020/highlights",
                      json={"text": "E", "latex": "E = mc^2"}).json()["id"]

    client.patch(f"/api/papers/eq2020/highlights/{hid}", json={"note": "check this"})

    stored = load_sidecar(proj.open_access / "eq2020.json").highlights[0]
    assert stored.latex == "E = mc^2" and stored.note == "check this"


def test_the_latex_reaches_the_reader(tmp_path):
    _proj, client = _client(tmp_path)
    client.post("/api/papers/eq2020/highlights", json={"text": "E", "latex": "E = mc^2"})

    (served,) = client.get("/api/papers/eq2020").json()["highlights"]

    assert served["latex"] == "E = mc^2", "the panel needs it to render the equation"
