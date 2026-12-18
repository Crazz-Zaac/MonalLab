"""Image -> LaTeX through a local pix2tex (LaTeX-OCR) server.

Why a local HTTP service rather than importing the model
--------------------------------------------------------
The issue (#64) names pix2tex, whose dependency tree is torch, transformers,
timm and opencv — a couple of gigabytes, and a multi-second import. Making that
a dependency of MonalLab would mean every user paid for it to read a PDF, and
`monal serve` would load a neural network at start-up.

pix2tex already ships an API server (``pix2tex[api]``, MIT, port 8502), so this
module is a stdlib HTTP client for it, exactly like llm/embeddings.py is for
Ollama. The weights live in that process; MonalLab holds no model code, and the
feature is simply absent — not broken — when the server is not running.

Nothing leaves the machine: the default URL is 127.0.0.1 and the only request
made is to that address. Pointing MONAL_LATEX_OCR_URL at a remote host would
send your page images there, which is why the default is loopback and why
`status()` reports the URL it is talking to.
"""
from __future__ import annotations

import json
import re
import secrets
import unicodedata
import urllib.error
import urllib.request

from .. import config


class LatexOcrError(RuntimeError):
    """The OCR server was reachable but could not convert the image."""


class LatexOcrUnavailable(LatexOcrError):
    """No OCR server is running (the feature is simply off)."""


#: Roughly the largest sensible crop of one equation at export resolution.
MAX_IMAGE_BYTES = 8 * 1024 * 1024


def _base(url: str | None) -> str:
    return (url or config.LATEX_OCR_URL).rstrip("/")


def install_hint(url: str | None = None) -> str:
    """How to turn the feature on, shown wherever it is reported as off."""
    return (
        f"No LaTeX-OCR server at {_base(url)}. Install it with "
        "`pip install \"pix2tex[api]\"` and run "
        "`python -m uvicorn pix2tex.api.app:app --port 8502` "
        "(the first run downloads the model). Everything stays on this machine."
    )


def status(url: str | None = None, timeout: float = 2.0) -> dict[str, object]:
    """Is a LaTeX-OCR server reachable? Never raises — this gates a UI control.

    The timeout is deliberately short: this is called to decide whether to show
    a button, so it must not hold up a page.
    """
    base = _base(url)
    try:
        with urllib.request.urlopen(base + "/", timeout=timeout) as resp:
            ok = 200 <= resp.status < 300
        return {"available": ok, "url": base,
                "detail": "" if ok else f"{base} answered with HTTP {resp.status}"}
    except (urllib.error.URLError, OSError) as e:
        return {"available": False, "url": base, "detail": install_hint(base), "error": str(e)}


def _multipart(image: bytes, filename: str, content_type: str) -> tuple[bytes, str]:
    """Encode one file as multipart/form-data under the field name pix2tex wants.

    Hand-rolled because MonalLab depends on nothing but the standard library.
    The filename is sanitised rather than trusted: it ends up inside a header.
    """
    safe = re.sub(r'[^A-Za-z0-9._-]', "_", filename or "equation.png")[:60] or "equation.png"
    boundary = "----monallab" + secrets.token_hex(16)
    body = b"".join([
        f"--{boundary}\r\n".encode(),
        f'Content-Disposition: form-data; name="file"; filename="{safe}"\r\n'.encode(),
        f"Content-Type: {content_type}\r\n\r\n".encode(),
        image,
        f"\r\n--{boundary}--\r\n".encode(),
    ])
    return body, f"multipart/form-data; boundary={boundary}"


# pix2tex returns the expression on its own, but prompts and some forks wrap it
# in math delimiters. Strip one layer so what is stored is always the bare
# expression, which is what KaTeX wants and what pastes into a document.
_WRAPPERS = (
    (r"\[", r"\]"), (r"\(", r"\)"), ("$$", "$$"), ("$", "$"),
)


def clean_latex(raw: str) -> str:
    """Normalise a model's answer into a bare LaTeX expression."""
    text = unicodedata.normalize("NFC", str(raw or "")).strip()
    # Models sometimes echo a fenced code block.
    fence = re.match(r"^```(?:latex|tex)?\s*(.*?)\s*```$", text, re.S | re.I)
    if fence:
        text = fence.group(1).strip()
    for open_, close in _WRAPPERS:
        if len(text) > len(open_) + len(close) and text.startswith(open_) and text.endswith(close):
            inner = text[len(open_): -len(close)].strip()
            if inner:
                text = inner
                break
    # Collapse the line breaks a model adds for readability; a stored
    # expression is one line, and LaTeX does not care.
    return re.sub(r"\s*\n\s*", " ", text).strip()


def to_latex(
    image: bytes,
    *,
    filename: str = "equation.png",
    content_type: str = "image/png",
    url: str | None = None,
    timeout: float | None = None,
) -> str:
    """Convert one cropped equation image to LaTeX.

    Raises LatexOcrUnavailable when no server is running (the caller should
    report the feature as off, not as broken) and LatexOcrError when a server
    answered but the conversion failed.
    """
    if not image:
        raise LatexOcrError("no image data")
    if len(image) > MAX_IMAGE_BYTES:
        raise LatexOcrError(
            f"image is {len(image) // 1024} KiB, over the {MAX_IMAGE_BYTES // 1024} KiB limit")

    base = _base(url)
    body, content_type_header = _multipart(image, filename, content_type)
    req = urllib.request.Request(
        base + "/predict/", data=body,
        headers={"Content-Type": content_type_header, "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout or config.LATEX_OCR_TIMEOUT) as resp:
            payload = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300] if hasattr(e, "read") else ""
        raise LatexOcrError(f"LaTeX-OCR returned HTTP {e.code}: {detail or e.reason}") from e
    except (urllib.error.URLError, OSError) as e:
        raise LatexOcrUnavailable(install_hint(base)) from e

    # The server returns a JSON string. Fall back to the raw body so a slightly
    # different server (or a proxy) still works rather than failing opaquely.
    try:
        decoded = json.loads(payload)
    except ValueError:
        decoded = payload
    if isinstance(decoded, dict):   # some forks wrap it
        decoded = decoded.get("latex") or decoded.get("result") or ""
    if not isinstance(decoded, str):
        raise LatexOcrError(f"LaTeX-OCR returned {type(decoded).__name__}, expected a string")

    latex = clean_latex(decoded)
    if not latex:
        raise LatexOcrError("LaTeX-OCR found no equation in that region")
    return latex
