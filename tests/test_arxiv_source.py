"""Equations from arXiv LaTeX source (#64): unpacking, numbering, macros.

No network: e-prints are built in memory, in each of the shapes arXiv serves
(gzipped tar, gzipped single file, plain tar, PDF only).
"""
from __future__ import annotations

import gzip
import io
import tarfile

import pytest

from monallab.ingest import arxiv_source as src
from monallab.ingest.arxiv import ArxivError


def _tar(files: dict[str, bytes], *, gz: bool = True, extra=None) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz" if gz else "w") as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        for info in extra or []:
            tar.addfile(info)
    return buf.getvalue()


def _eqs(body: str, **kw):
    return src.extract_equations(body, **kw)


# --- unpacking ---------------------------------------------------------------


def test_a_gzipped_tar_yields_only_its_tex_files():
    link = tarfile.TarInfo("evil.tex")
    link.type = tarfile.SYMTYPE
    link.linkname = "/etc/passwd"
    data = _tar({"main.tex": b"\\documentclass{article}", "fig.png": b"\x89PNG",
                 "sec/intro.tex": b"hello"}, extra=[link])

    files = src.unpack(data)

    assert sorted(files) == ["main.tex", "sec/intro.tex"], "links and non-TeX are skipped"


def test_a_plain_tar_and_a_gzipped_single_file_both_work():
    assert "main.tex" in src.unpack(_tar({"main.tex": b"\\begin{document}"}, gz=False))
    assert src.unpack(gzip.compress(b"\\documentclass{article}\\begin{document}x"))["main.tex"]


def test_a_pdf_only_eprint_has_no_source():
    assert src.unpack(b"%PDF-1.5 ...") == {}
    assert src.unpack(gzip.compress(b"%PDF-1.5 ...")) == {}


def test_a_gzip_bomb_is_stopped(monkeypatch):
    monkeypatch.setattr(src, "MAX_UNPACKED", 10_000)

    with pytest.raises(ArxivError, match="size limit"):
        src.unpack(gzip.compress(b"\\" + b"x" * 50_000))


def test_paths_cannot_climb_out_of_the_archive():
    files = src.unpack(_tar({"../../outside.tex": b"x", "/abs/main.tex": b"y"}))
    assert all(not k.startswith(("/", "..")) for k in files)


# --- the document ------------------------------------------------------------


def test_inputs_are_followed_in_document_order_and_comments_dropped():
    files = {
        "paper.tex": (
            "\\documentclass{article}\n\\newcommand{\\R}{\\mathbb{R}}\n"
            "\\begin{document}\n\\input{sec/a}\n\\include{sec/b.tex}\n"
            "% \\input{sec/ghost}\n50\\% of it\n\\end{document}\nafter"
        ),
        "sec/a.tex": "A-text",
        "sec/b.tex": "B-text",
        "sec/ghost.tex": "GHOST",
        "unused.tex": "UNUSED",
    }

    pre, body = src.resolve_document(files)

    assert "\\newcommand" in pre
    assert body.index("A-text") < body.index("B-text")
    assert "GHOST" not in body and "UNUSED" not in body and "after" not in body
    assert "50\\% of it" in body, "an escaped percent is text, not a comment"


def test_an_input_cycle_does_not_loop():
    files = {"main.tex": "\\begin{document}\\input{a}\\end{document}",
             "a.tex": "A\\input{b}", "b.tex": "B\\input{a}"}
    _pre, body = src.resolve_document(files)
    assert body.count("A") == 1


# --- numbering ---------------------------------------------------------------


def test_numbered_and_unnumbered_environments():
    eqs = _eqs(
        r"\begin{equation} a=1 \label{eq:a} \end{equation}"
        r"\begin{equation*} b=2 \end{equation*}"
        r"\[ c=3 \]"
        r"$$ d=4 $$"
        r"\begin{equation} e=5 \nonumber \end{equation}"
        r"\begin{equation} f=6 \tag{$\star$} \end{equation}"
        r"\begin{equation} g=7 \end{equation}"
    )

    assert [(e["latex"], e["numbers"]) for e in eqs] == [
        ("a=1", ["1"]), ("b=2", []), ("c=3", []), ("d=4", []),
        ("e=5", []), ("f=6", ["$\\star$"]), ("g=7", ["2"]),
    ]
    assert eqs[0]["label"] == "eq:a"
    assert all(e["display"] for e in eqs)


def test_align_numbers_each_row_and_skips_nonumber():
    (eq,) = _eqs(
        r"\begin{align} x &= 1 \\ y &= \begin{cases} 1 \\ 2 \end{cases} \nonumber \\[2pt]"
        r" z &= {a \\ b} \end{align}"
    )

    assert eq["numbers"] == ["1", "2"]
    assert [r["number"] for r in eq["rows"]] == ["1", "", "2"]
    assert "cases" in eq["rows"][1]["latex"], "nested \\\\ does not split a row"
    assert eq["katex"].startswith("\\begin{aligned}")


def test_subequations_and_per_section_numbering_with_an_appendix():
    body = (
        r"\section{Intro}\begin{equation}a\end{equation}"
        r"\begin{subequations}\begin{align}b\\c\end{align}\end{subequations}"
        r"\section*{Unnumbered}\section{Method}\subsection{Detail}"
        r"\begin{equation}d\end{equation}"
        r"\appendix\section{Proofs}\begin{equation}e\end{equation}"
    )

    nums = [e["numbers"] for e in _eqs(body, per_section=True)]

    assert nums == [["1.1"], ["1.2a", "1.2b"], ["2.1"], ["A.1"]]
    plain = [e["numbers"] for e in _eqs(body)]
    assert plain == [["1"], ["2a", "2b"], ["3"], ["4"]]


def test_inline_maths_is_kept_but_marked_inline():
    eqs = _eqs(r"Let $x_t$ be the input and \(h\) the state. It costs \$5 or \$6.")

    assert [(e["latex"], e["env"], e["display"]) for e in eqs] == [
        ("x_t", "inline", False), ("h", "inline", False)]


def test_a_line_break_in_prose_is_not_display_maths():
    assert _eqs(r"First line\\[3pt] second line\\ third") == []


def test_context_is_plain_prose_without_citations():
    (eq,) = [e for e in _eqs(
        r"We follow \citet{vaswani2017} and compute \textbf{attention} as in "
        r"Eq.~\eqref{eq:a}: \begin{equation} y = f(x) \end{equation} where $f$ is learned."
    ) if e["display"]]

    assert "vaswani2017" not in eq["before"] and "eq:a" not in eq["before"]
    assert eq["before"].endswith("compute attention as in Eq. :")
    assert eq["after"].startswith("where")


# --- macros ------------------------------------------------------------------


def test_macros_in_the_form_katex_takes():
    pre = (
        r"\newcommand{\R}{\mathbb{R}}"
        r"\newcommand\norm[1]{\left\|#1\right\|}"
        r"\renewcommand{\vec}[2][x]{\mathbf{#2}}"
        r"\DeclareMathOperator*{\argmax}{arg\,max}"
        r"\DeclareMathOperator{\Tr}{Tr}"
        r"\def\eps{\varepsilon}"
        r"\def\pair#1#2{(#1,#2)}"
        r"\providecommand{\R}{WRONG}"
    )

    m = src.extract_macros(pre)

    assert m["\\R"] == "\\mathbb{R}", "providecommand does not override"
    assert m["\\norm"] == "\\left\\|#1\\right\\|"
    assert m["\\vec"] == "\\mathbf{#2}"
    assert m["\\argmax"] == "\\operatorname*{arg\\,max}"
    assert m["\\Tr"] == "\\operatorname{Tr}"
    assert m["\\eps"] == "\\varepsilon"
    assert "\\pair" not in m, "\\def with parameters is skipped, not guessed"


def test_parse_source_end_to_end():
    files = {
        "main.tex": (
            "\\documentclass{article}\\numberwithin{equation}{section}"
            "\\newcommand{\\R}{\\mathbb{R}}\\begin{document}"
            "\\section{Model}\\input{model}\\end{document}"
        ),
        "model.tex": "The map is \\begin{equation}\\label{eq:f} f: \\R^n \\to \\R \\end{equation}",
    }

    out = src.parse_source(files)

    (eq,) = out["equations"]
    assert (eq["numbers"], eq["label"], eq["latex"]) == (["1.1"], "eq:f", "f: \\R^n \\to \\R")
    assert out["macros"]["\\R"] == "\\mathbb{R}"


def test_a_starred_align_is_split_into_rows_but_not_numbered():
    eq, _c = _eqs(r"\begin{align*} a &= 1 \\ b &= 2 \end{align*}\begin{equation}c\end{equation}")

    assert eq["numbers"] == [] and [r["latex"] for r in eq["rows"]] == ["a &= 1", "b &= 2"]
    assert [r["number"] for r in eq["rows"]] == ["", ""]
    # ...and it does not advance the counter.
    assert _eqs(r"\begin{align*} a \\ b \end{align*}\begin{equation}c\end{equation}")[1][
        "numbers"] == ["1"]


# --- regressions found by parsing 15 real e-prints ---------------------------


def test_a_space_in_end_equation_does_not_merge_two_equations():
    # Perelman's math/0211159 has "\end {equation}"; read as no end at all, it
    # swallowed the next equation and shifted every later number by one.
    eqs = _eqs(r"\begin{equation} a \end {equation} \begin {equation} b \end{equation}"
               r"\begin{equation} c \end{equation}")

    assert [(e["latex"], e["numbers"]) for e in eqs] == [("a", ["1"]), ("b", ["2"]), ("c", ["3"])]


def test_a_number_this_row_macro_numbers_rows_of_a_starred_align():
    # The VAE paper numbers 24 equations this way, inside align*.
    files = {"main.tex": (
        r"\documentclass{article}"
        r"\newcommand{\eqnr}{\addtocounter{equation}{1}\tag{\theequation}}"
        r"\begin{document}"
        r"\begin{align*} a &= b \eqnr \\ c &= d \\ e &= f \eqnr\label{eq:e} \end{align*}"
        r"\begin{equation} g \end{equation}"
        r"\end{document}")}

    a, g = src.parse_source(files)["equations"]

    assert [r["number"] for r in a["rows"]] == ["1", "", "2"]
    assert a["numbers"] == ["1", "2"] and g["numbers"] == ["3"]
    assert "addtocounter" not in a["rows"][0]["latex"] and "tag" not in a["rows"][0]["latex"]


def test_a_macro_that_wraps_the_equation_environment_is_expanded():
    # Every equation in the Focal Loss paper is written \eqnnm{label}{body}.
    files = {"main.tex": (
        r"\documentclass{article}"
        r"\newcommand{\eqnnm}[2]{\begin{equation}\label{eq:#1}#2\end{equation}\ignorespaces}"
        r"\newcommand{\CE}{\mathrm{CE}}"
        r"\begin{document}"
        r"loss \eqnnm{ce}{\CE(p,y) = -\log(p)} and \eqnnm{fl}{\mathrm{FL} = -(1-p)^\gamma}"
        r" then \eqnnm{broken}"  # called wrongly: left alone, no crash
        r"\end{document}")}

    out = src.parse_source(files)

    ce, fl = out["equations"]
    assert (ce["numbers"], ce["label"], ce["latex"]) == (["1"], "eq:ce", r"\CE(p,y) = -\log(p)")
    assert (fl["numbers"], fl["label"]) == (["2"], "eq:fl")
    assert out["macros"][r"\CE"] == r"\mathrm{CE}", "ordinary macros stay for KaTeX"


def test_a_tag_in_a_starred_display_is_its_number():
    eqs = _eqs(r"\begin{equation*} a \tag{A} \end{equation*}"
               r"\[ b \tag{\theequation} \]"
               r"\begin{equation} c \end{equation}")

    assert [e["numbers"] for e in eqs] == [["A"], ["1"], ["2"]]
