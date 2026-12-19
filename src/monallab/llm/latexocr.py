"""Image -> LaTeX for one cropped equation, locally (#64).

The engine
----------
RapidLaTeXOCR (Apache-2.0): the pix2tex model converted to ONNX, run with ONNX
Runtime. No PyTorch, a sub-second CPU recognition, and it is loaded in-process
only when an equation is first converted, so `monal serve` starts as fast as
ever and the base install carries none of it.

Two alternatives were set aside on purpose:

* **pix2tex itself** pulls in torch/transformers/timm — gigabytes, for one
  button.
* **TeXlet** is smaller and faster, but its code *and* weights are AGPL-3.0,
  and MonalLab keeps AGPL software out of its dependencies (the same rule that
  keeps PyMuPDF optional and undeclared).

The model files
---------------
RapidLaTeXOCR would download its weights by itself the first time it is
constructed, into its own package directory, without checking the HTTP status
of what it saved. We never let it: the files are fetched only by
``monal math download``, checked against the SHA-256 sums pinned below, and
handed to the engine as explicit paths. Converting an equation therefore makes
no network request at all, and a half-downloaded or substituted file is
refused rather than loaded.
"""
from __future__ import annotations

import hashlib
import importlib.util
import io
import re
import tempfile
import threading
import time
import unicodedata
import urllib.request
from pathlib import Path
from typing import Any
from collections.abc import Callable

from .. import config

ENGINE = "RapidLaTeXOCR"
MODEL_URL = "https://github.com/RapidAI/RapidLaTeXOCR/releases/download/v0.0.0"
# name -> (sha256, bytes). Pinned from the v0.0.0 release assets.
MODEL_FILES: dict[str, tuple[str, int]] = {
    "image_resizer.onnx": (
        "e0b075c39700f64d50400f39c8fc186bbb3b5d84d31864008313f376603aca9d", 38967751),
    "encoder.onnx": ("01bf5dc25539ca0cd5b1bd29296ea495977a6ba5f629dc4178277809d26e5e7d", 89008136),
    "decoder.onnx": ("bd695497bf1b22279b7626f5916c79226e1e244c84355f8da7edfd2d921d0072", 50952726),
    "tokenizer.json": ("1dc27b18d6a518d0d5ff3f4bb7bd98521fe80ad39e5b2a246d4109f1bb9d5019", 24174),
}

#: Roughly the largest sensible crop of one equation.
MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_IMAGE_SIDE = 4000

# The engine's own default allows 512 tokens. A model that loses its place
# emits filler (`\;\;\;…`) or a made-up multi-line array until that limit,
# which took 17 s on a laptop. Measured on 64 real equations from 12 papers:
# correct results ran to 173 tokens and failed ones mostly to 178-256, so the
# ceiling sits just above the longest correct one.
MAX_SEQ_LEN = 192
# On a degenerate answer, try once more with the crop shrunk by this factor:
# in testing, the same equation read cleanly a little smaller.
RETRY_SCALE = 0.7


class LatexOcrError(RuntimeError):
    """The engine ran but could not convert the image."""


class LatexOcrUnavailable(LatexOcrError):
    """The optional engine or its model files are not installed (feature off)."""


# --- installation state ------------------------------------------------------


def model_dir() -> Path:
    return Path(config.MATH_MODEL_DIR)


def engine_installed() -> bool:
    """Is the optional extra installed? Checked without importing it."""
    return importlib.util.find_spec("rapid_latex_ocr") is not None


def missing_models(directory: Path | None = None) -> list[str]:
    """Model files that are absent or the wrong size.

    Size, not hash: this runs on every status check and hashing 180 MB each
    time would be slow. The hash is verified when the files are downloaded.
    """
    d = directory or model_dir()
    out = []
    for name, (_sha, size) in MODEL_FILES.items():
        p = d / name
        try:
            if p.stat().st_size != size:
                out.append(name)
        except OSError:
            out.append(name)
    return out


def install_hint() -> str:
    if not engine_installed():
        return ('Equation OCR is not installed. Install it with '
                '`pip install "monallab[math]"` (Python 3.10-3.12), then run '
                '`monal math download` once. Everything runs on this machine.')
    if missing_models():
        return ("The equation OCR model is not downloaded yet. Run "
                "`monal math download` once (about 180 MB); after that, "
                "recognition makes no network requests.")
    return ""


def status() -> dict[str, Any]:
    """Can equations be recognised here? Never raises: it gates a UI control."""
    installed = engine_installed()
    missing = missing_models()
    return {
        "available": installed and not missing,
        "engine": ENGINE,
        "engine_installed": installed,
        "models_present": not missing,
        "model_dir": str(model_dir()),
        "detail": install_hint(),
    }


def download_models(
    directory: Path | None = None,
    *,
    progress: Callable[[str, int, int], None] | None = None,
    base_url: str = MODEL_URL,
    timeout: float = 60,
) -> list[str]:
    """Fetch the model files that are missing, verifying each one's SHA-256.

    Each file is written to a temporary name and renamed only once its hash
    matches, so an interrupted or tampered download never looks installed.
    Returns the names that were downloaded.
    """
    d = directory or model_dir()
    d.mkdir(parents=True, exist_ok=True)
    fetched = []
    for name in missing_models(d):
        sha, size = MODEL_FILES[name]
        req = urllib.request.Request(f"{base_url}/{name}",
                                     headers={"User-Agent": "MonalLab (local research tool)"})
        digest = hashlib.sha256()
        got = 0
        with tempfile.NamedTemporaryFile(dir=d, prefix=f".{name}.", delete=False) as tmp:
            tmp_path = Path(tmp.name)
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    while True:
                        chunk = resp.read(1 << 16)
                        if not chunk:
                            break
                        got += len(chunk)
                        if got > size:
                            raise LatexOcrError(f"{name}: larger than the expected {size} bytes")
                        digest.update(chunk)
                        tmp.write(chunk)
                        if progress:
                            progress(name, got, size)
            except LatexOcrError:
                tmp_path.unlink(missing_ok=True)
                raise
            except Exception as e:  # noqa: BLE001
                tmp_path.unlink(missing_ok=True)
                raise LatexOcrError(f"could not download {name}: {e}") from e
        if digest.hexdigest() != sha:
            tmp_path.unlink(missing_ok=True)
            raise LatexOcrError(f"{name}: checksum mismatch, refusing to install it")
        tmp_path.replace(d / name)
        fetched.append(name)
    return fetched


# --- the engine (loaded once, on first use) ----------------------------------

_engine: Any = None
_lock = threading.Lock()


def _load_engine() -> Any:
    """Construct the engine from our verified files. Caller holds _lock."""
    global _engine
    if _engine is not None:
        return _engine
    if not engine_installed() or missing_models():
        raise LatexOcrUnavailable(install_hint())
    try:
        from rapid_latex_ocr import LaTeXOCR
    except Exception as e:  # noqa: BLE001 — a broken install is "off", with the reason
        raise LatexOcrUnavailable(f"Equation OCR failed to load: {e}") from e

    d = model_dir()
    # Our own config, to lower max_seq_len; the rest are the engine's defaults.
    cfg = d / "monallab-config.yaml"
    cfg.write_text(
        "max_width: 672\nmax_height: 192\nmin_height: 32\nmin_width: 32\n"
        f"bos_token: 1\nmax_seq_len: {MAX_SEQ_LEN}\neos_token: 2\ntemperature: 0.00001\n",
        encoding="utf-8",
    )
    # Explicit paths for every file: the engine only downloads when one is None.
    _engine = LaTeXOCR(
        config_path=cfg,
        image_resizer_path=d / "image_resizer.onnx",
        encoder_path=d / "encoder.onnx",
        decoder_path=d / "decoder.onnx",
        tokenizer_json=d / "tokenizer.json",
    )
    return _engine


# --- output cleaning ---------------------------------------------------------

# Models and some prompts wrap the expression in math delimiters. Strip one
# layer so what is stored is the bare expression, which is what KaTeX wants and
# what pastes into a document.
_WRAPPERS = ((r"\[", r"\]"), (r"\(", r"\)"), ("$$", "$$"), ("$", "$"))
# Spacing the model appends after the last symbol: meaningless at the end.
_TRAILING_SPACE = re.compile(
    r"(?:\s|\\[,;:! ]|\\q?quad|~|\{\\mathrm\{~\}\}|\{\s*\})+$")
# The equation's printed number, "(3)" or "(2.1a)", when the selection took it
# in: it is the paper's numbering, not part of the expression. The model sets
# it off with \quad/\qquad; a plain space before "(3)" is maths, and stays.
_TRAILING_NUMBER = re.compile(
    r"(?:\s|\\[,;:! ]|~)*\\q?quad(?:\s|\\[,;:! ]|\\q?quad|~)*"
    r"\(\s*(?:[A-Z]\.?)?\d+(?:\.\d+)*[a-h]?\s*\)$")
# A short chunk repeated many times in a row: the model has lost its place.
_REPEAT = re.compile(r"(.{1,16}?)\1{7,}", re.S)


def clean_latex(raw: str) -> str:
    """Normalise a model's answer into a bare, one-line LaTeX expression."""
    text = unicodedata.normalize("NFC", str(raw or "")).strip()
    fence = re.match(r"^```(?:latex|tex)?\s*(.*?)\s*```$", text, re.S | re.I)
    if fence:
        text = fence.group(1).strip()
    for open_, close in _WRAPPERS:
        if len(text) >= len(open_) + len(close) and text.startswith(open_) and text.endswith(close):
            inner = text[len(open_): -len(close)].strip()
            if not inner:
                return ""  # delimiters around nothing: no equation
            # "$a$ + $b$" is not one wrapped expression: don't strip that.
            if not (open_ == "$" and re.search(r"(?<!\\)\$", inner)):
                text = inner
                break
    text = re.sub(r"\s*\n\s*", " ", text).strip()
    text = _TRAILING_NUMBER.sub("", text)
    return _TRAILING_SPACE.sub("", text).strip()


def looks_degenerate(latex: str) -> bool:
    """Did the model run away instead of reading an equation?"""
    return len(latex) >= MAX_SEQ_LEN * 3 or bool(_REPEAT.search(latex))


# --- recognition -------------------------------------------------------------


def _check_image(image: bytes) -> Any:
    """Validate and decode the image with Pillow (an engine dependency)."""
    if not image:
        raise LatexOcrError("no image data")
    if len(image) > MAX_IMAGE_BYTES:
        raise LatexOcrError(
            f"image is {len(image) // 1024} KiB, over the {MAX_IMAGE_BYTES // 1024} KiB limit")
    from PIL import Image

    try:
        img = Image.open(io.BytesIO(image))
        img.load()
    except Exception as e:  # noqa: BLE001
        raise LatexOcrError(f"not a readable image: {e}") from e
    if max(img.size) > MAX_IMAGE_SIDE:
        raise LatexOcrError(f"image is {img.size[0]}x{img.size[1]}; select a single equation")
    return img.convert("RGB")


def _png(img: Any) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def to_latex(image: bytes) -> dict[str, Any]:
    """Convert one cropped equation image to LaTeX.

    Returns ``{"latex", "seconds", "warning"}``. ``warning`` is non-empty when
    the answer still looks unreliable after a retry: it is returned anyway,
    for the user to correct, rather than thrown away.

    Raises LatexOcrUnavailable when the optional engine or its model is not
    installed (report the feature as off) and LatexOcrError when it ran but
    failed. Never touches the network.
    """
    if not engine_installed() or missing_models():
        raise LatexOcrUnavailable(install_hint())
    img = _check_image(image)

    started = time.perf_counter()
    with _lock:  # one recognition at a time; also guards the lazy load
        engine = _load_engine()

        def run(data: bytes) -> str:
            try:
                raw, _elapsed = engine(data)
            except Exception as e:  # noqa: BLE001
                raise LatexOcrError(f"{ENGINE} could not read that region: {e}") from e
            return clean_latex(raw)

        latex = run(_png(img))
        warning = ""
        if looks_degenerate(latex):
            w, h = img.size
            smaller = img.resize((max(1, int(w * RETRY_SCALE)), max(1, int(h * RETRY_SCALE))))
            retry = run(_png(smaller))
            if retry and not looks_degenerate(retry):
                latex = retry
            else:
                latex = min((x for x in (latex, retry) if x), key=len, default="")
                warning = "This result looks unreliable; check it against the page."
    if not latex:
        raise LatexOcrError("no equation found in that region")
    return {"latex": latex, "seconds": round(time.perf_counter() - started, 3),
            "warning": warning}
