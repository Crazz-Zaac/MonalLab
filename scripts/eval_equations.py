#!/usr/bin/env python3
"""Measure equation detection, source matching and OCR on real arXiv papers (#64).

For each paper this downloads the arXiv e-print (the authors' LaTeX) and the
PDF, then checks the reader's three routes to LaTeX against each other:

1. **Detection vs source.** The equation numbers the reader finds in the PDF
   (frontend/mathdetect.js, through scripts/detect_equations.cjs) must exist
   in the LaTeX source, on the same PDF page (within one).
2. **Matching by text.** With the number withheld, the text PDF.js extracts
   from each detected equation should pick the right source equation, or
   give no answer; a wrong answer is the failure that matters.
3. **OCR** (``--ocr``). Each detected equation is cropped the way the reader
   crops it (about 24 px per em) and read by the local engine; the result is
   compared with the source by the symbols both would print, and timed.

Prerequisites:
    pip install -e .                  # the parser, matcher and pypdf
    node                              # 18 or later, for the detector
    # for --ocr only:
    pip install "monallab[math]" pypdfium2   # Python 3.10-3.12
    monal math download

Run:
    python scripts/eval_equations.py                     # the 15 default papers
    python scripts/eval_equations.py 1706.03762 2006.11239 --ocr
    python scripts/eval_equations.py --ocr --json results.json

Papers and their PDFs are cached (``--cache``), so a second run makes no
requests; arXiv is asked politely (one request at a time, a pause between).

Exit codes:
    0  every detected equation number exists in its paper's source
    1  a detected number is missing from the source (a detection or parsing bug)
    2  prerequisites missing (node, network for an uncached paper, or for --ocr
       the engine, its model or pypdfium2)
"""
from __future__ import annotations

import argparse
import difflib
import io
import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from monallab.ingest import arxiv, arxiv_source, equations  # noqa: E402

# Chosen to cover the layouts that each broke detection or parsing once:
# Times and Computer Modern bodies, one and two columns, numbering by
# author macros, an environment-wrapping macro, a PDF-only e-print (Adam),
# papers with no numbered equations, and per-section numbering (Perelman).
DEFAULT_PAPERS = [
    "1312.6114",     # VAE: rows numbered by a \tag{\theequation} macro
    "1406.2661",     # GANs
    "1412.6980",     # Adam: e-print is a PDF wrapper, no LaTeX
    "1502.03167",    # BatchNorm: two columns, no numbered equations
    "1503.02531",    # distillation
    "1505.04597",    # U-Net: Computer Modern body
    "1606.03498",    # Improved GANs: no numbered equations
    "1609.02907",    # GCN: results table with "(185s)"
    "1703.03400",    # MAML: two columns, limits under sums
    "1706.03762",    # Attention
    "1708.02002",    # Focal Loss: two columns, \eqnnm{label}{body} macro
    "2002.05709",    # SimCLR: two columns
    "2006.11239",    # DDPM: tall align rows
    "2106.09685",    # LoRA: tables with maths
    "math/0211159",  # Perelman: CM body, (1.1) numbering, "\end {equation}"
]

USER_AGENT = "MonalLab equation evaluation (scripts/eval_equations.py)"
OCR_EM_PX = 24  # the reader's crop size, frontend/app.js OCR_EM_PX


class Missing(RuntimeError):
    """A prerequisite is missing (exit 2)."""


# --- fetching ------------------------------------------------------------------


def fetch(url: str, dest: Path) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    tmp = dest.with_suffix(dest.suffix + ".part")
    try:
        with urllib.request.urlopen(req, timeout=90) as resp, open(tmp, "wb") as fh:
            shutil.copyfileobj(resp, fh)
    except Exception as e:  # noqa: BLE001
        tmp.unlink(missing_ok=True)
        raise Missing(f"could not download {url}: {e}") from e
    tmp.replace(dest)
    time.sleep(1.0)  # be gentle with arXiv


def paper_files(arxiv_id: str, cache: Path) -> tuple[Path, Path]:
    stem = arxiv_id.replace("/", "_")
    eprint, pdf = cache / f"{stem}.eprint", cache / f"{stem}.pdf"
    if not eprint.exists():
        fetch(f"https://arxiv.org/e-print/{arxiv_id}", eprint)
    if not pdf.exists():
        fetch(f"https://arxiv.org/pdf/{arxiv_id}", pdf)
    return eprint, pdf


def detect(pdfs: list[Path], max_pages: int) -> dict[str, dict]:
    node = shutil.which("node")
    if not node:
        raise Missing("node is required to run the reader's detector")
    proc = subprocess.run(
        [node, str(ROOT / "scripts" / "detect_equations.cjs"), *map(str, pdfs),
         "--max-pages", str(max_pages)],
        capture_output=True, text=True, check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"detector failed:\n{proc.stderr[-2000:]}")
    return json.loads(proc.stdout)


# --- comparing -------------------------------------------------------------------


def expand_simple_macros(latex: str, macros: dict[str, str]) -> str:
    """Inline argument-free author macros (\\bx -> \\mathbf{x}) so that the
    source and an OCR result can be compared by what they print."""
    for _ in range(3):
        for name, value in macros.items():
            if "#" not in value:
                latex = re.sub(re.escape(name) + r"(?![A-Za-z@])", lambda _m, v=value: v, latex)
    return latex


def similarity(a: str, b: str) -> float:
    x, y = equations._symbols(a), equations._symbols(b)
    return difflib.SequenceMatcher(None, x, y, autojunk=False).ratio() if x and y else 0.0


def evaluate_paper(arxiv_id: str, eprint: Path, pdf: Path, found: dict) -> dict:
    files = arxiv_source.unpack(eprint.read_bytes())
    parsed = arxiv_source.parse_source(files) if files else {"equations": [], "macros": {}}
    eqs = parsed["equations"]
    equations.place_on_pages(eqs, arxiv.page_texts(pdf))
    numbered = {n: e for e in eqs if e["display"] for n in e["numbers"]}
    rows_by_number = {}
    for e in eqs:
        for r in (e["rows"] or []):
            if r["number"]:
                rows_by_number[r["number"]] = r["latex"]
        for n in e["numbers"]:
            rows_by_number.setdefault(n, e["latex"])

    detected = [d for d in found["eqs"] if d["number"]]
    has_source = bool(numbered)
    agree = [d for d in detected if d["number"] in numbered]
    unknown = [d["number"] for d in detected if d["number"] not in numbered] if has_source else []
    on_page = [d for d in agree
               if numbered[d["number"]].get("page") is not None
               and abs(numbered[d["number"]]["page"] - d["page"]) <= 1]
    scanned = min(found["pages"], 40)
    missed = sorted(
        (n for n, e in numbered.items()
         if (e.get("page") or scanned + 1) <= scanned
         and not any(d["number"] == n for d in detected)),
        key=lambda n: (len(n), n))

    text = {"right": 0, "wrong": 0, "none": 0, "wrong_cases": []}
    for d in agree:
        m = equations.match(eqs, page=d["page"], text=d["text"])
        if m["equation"] is None:
            text["none"] += 1
        elif d["number"] in m["equation"]["numbers"]:
            text["right"] += 1
        else:
            text["wrong"] += 1
            text["wrong_cases"].append([d["number"], m["equation"]["numbers"]])

    return {
        "paper": arxiv_id, "has_source": has_source, "pages": found["pages"],
        # Any equation at all, inline included: Adam's e-print has a .tex
        # file, but it only wraps a PDF.
        "equations_in_source": bool(eqs),
        "source_numbered": len(numbered), "macros": len(parsed["macros"]),
        "detected": len(found["eqs"]), "detected_numbered": len(detected),
        "agree": len(agree), "on_page": len(on_page), "unknown": unknown, "missed": missed,
        "text": text,
        "_eqs": eqs, "_macros": parsed["macros"], "_rows": rows_by_number, "_agree": agree,
    }


# --- OCR -------------------------------------------------------------------------


def load_ocr():
    try:
        import pypdfium2 as pdfium  # noqa: F401
    except ImportError as e:
        raise Missing("--ocr needs pypdfium2 to render crops: pip install pypdfium2") from e
    from monallab.llm import latexocr

    st = latexocr.status()
    if not st["available"]:
        raise Missing(st["detail"])
    return latexocr


def ocr_paper(result: dict, pdf: Path, latexocr, per_paper: int) -> list[dict]:
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(str(pdf))
    out = []
    try:
        for d in result["_agree"][:per_paper]:
            page = doc[d["page"] - 1]
            _w, h = page.get_size()
            scale = OCR_EM_PX / max(4.0, d["size"] * h)
            img = page.render(scale=scale).to_pil()
            r = d["rect"]
            crop = img.crop((
                int(r["x"] * img.width), int(r["y"] * img.height),
                int((r["x"] + r["w"]) * img.width), int((r["y"] + r["h"]) * img.height)))
            buf = io.BytesIO()
            crop.convert("RGB").save(buf, format="PNG")
            try:
                got = latexocr.to_latex(buf.getvalue())
            except latexocr.LatexOcrError as e:
                got = {"latex": "", "seconds": 0.0, "warning": str(e)}
            want = expand_simple_macros(result["_rows"][d["number"]], result["_macros"])
            out.append({
                "paper": result["paper"], "number": d["number"], "page": d["page"],
                "similarity": round(similarity(want, got["latex"]), 3),
                "seconds": round(got["seconds"], 3), "warning": got["warning"],
                "latex": got["latex"], "source": want,
            })
    finally:
        doc.close()
    return out


# --- report ----------------------------------------------------------------------


def report(results: list[dict], ocr: list[dict] | None) -> int:
    print(f"{'paper':14} {'src#':>4} {'pdf#':>4} {'agree':>5} {'page':>4} {'miss':>4}"
          "  text: right/wrong/none")
    bad = []
    for r in results:
        t = r["text"]
        note = ("" if r["has_source"]
                else "   (no numbered equations in the source)" if r["equations_in_source"]
                else "   (no equations in the e-print's LaTeX: OCR only)")
        print(f"{r['paper']:14} {r['source_numbered']:4} {r['detected_numbered']:4} {r['agree']:5} "
              f"{r['on_page']:4} {len(r['missed']):4}  {t['right']}/{t['wrong']}/{t['none']}{note}")
        if r["unknown"]:
            print(f"{'':14} detected numbers not in the source: {r['unknown']}")
            bad.append(r["paper"])
        if r["missed"]:
            print(f"{'':14} source numbers not detected: {r['missed'][:12]}")
        if t["wrong_cases"]:
            print(f"{'':14} text matched the wrong equation: {t['wrong_cases'][:8]}")

    with_src = [r for r in results if r["has_source"]]
    total = sum(r["detected_numbered"] for r in with_src)
    agree = sum(r["agree"] for r in with_src)
    on_page = sum(r["on_page"] for r in with_src)
    print(f"\ndetected numbers that exist in the source: {agree} of {total}"
          f", on the right page: {on_page}")
    print(f"source numbers missed: {sum(len(r['missed']) for r in with_src)} of "
          f"{sum(r['source_numbered'] for r in with_src)}")
    right = sum(r["text"]["right"] for r in with_src)
    wrong = sum(r["text"]["wrong"] for r in with_src)
    none = sum(r["text"]["none"] for r in with_src)
    print(f"matching by text, number withheld: {right} right, {wrong} wrong, {none} no answer")

    if ocr:
        sims = [o["similarity"] for o in ocr]
        secs = [o["seconds"] for o in ocr if o["seconds"]]
        print(f"\nOCR, {len(ocr)} equations: median similarity {statistics.median(sims):.2f}; "
              f">=0.9: {sum(s >= 0.9 for s in sims)}, >=0.7: {sum(s >= 0.7 for s in sims)}, "
              f"<0.5: {sum(s < 0.5 for s in sims)}")
        if secs:
            print(f"time: median {statistics.median(secs):.2f}s, max {max(secs):.2f}s, "
                  f"under 3 s: {sum(s <= 3 for s in secs)} of {len(secs)}")
        for o in sorted(ocr, key=lambda o: o["similarity"])[:5]:
            print(f"  worst: {o['paper']} ({o['number']}) {o['similarity']:.2f} {o['seconds']:.1f}s"
                  f"  {o['latex'][:60]}")
    return 1 if bad else 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("papers", nargs="*", default=DEFAULT_PAPERS,
                    help="arXiv ids (default: 15 papers)")
    ap.add_argument("--cache", type=Path,
                    default=Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
                    / "monallab" / "eval-equations",
                    help="where downloaded e-prints and PDFs are kept")
    ap.add_argument("--ocr", action="store_true",
                    help="also run the local OCR engine on each paper")
    ap.add_argument("--per-paper", type=int, default=8,
                    help="equations OCR'd per paper (default 8)")
    ap.add_argument("--max-pages", type=int, default=40)
    ap.add_argument("--json", type=Path, help="write every result to this file")
    args = ap.parse_args(argv)

    try:
        latexocr = load_ocr() if args.ocr else None
        args.cache.mkdir(parents=True, exist_ok=True)
        files = {p: paper_files(p, args.cache) for p in args.papers}
        found = detect([pdf for _e, pdf in files.values()], args.max_pages)
    except Missing as e:
        print(f"missing prerequisite: {e}", file=sys.stderr)
        return 2

    results, ocr = [], [] if args.ocr else None
    for p, (eprint, pdf) in files.items():
        r = evaluate_paper(p, eprint, pdf, found[str(pdf)])
        results.append(r)
        if latexocr is not None:
            ocr.extend(ocr_paper(r, pdf, latexocr, args.per_paper))

    code = report(results, ocr)
    if args.json:
        public = [{k: v for k, v in r.items() if not k.startswith("_")} for r in results]
        args.json.write_text(json.dumps({"papers": public, "ocr": ocr}, indent=1))
    return code


if __name__ == "__main__":
    sys.exit(main())
