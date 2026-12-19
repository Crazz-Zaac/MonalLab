"""Equations from a paper's arXiv LaTeX source (#64).

For an arXiv paper the exact LaTeX of every equation is in the e-print the
authors uploaded, so no model is needed. One request fetches it (only when the
user asks for an equation), and the result is cached per version.

The e-print is untrusted input, so it is never extracted to disk: the archive
is read in memory, only regular ``.tex`` members are decoded, and every size is
capped (download, decompressed total, each file).

Numbering follows LaTeX closely enough to match the ``(n)`` printed in the PDF:
numbered environments count one per row, ``\\nonumber``/``\\notag`` skip a row,
``\\tag{…}`` replaces the number, ``subequations`` gives 3a, 3b, … and
``\\numberwithin{equation}{section}`` gives 2.1, 2.2, … (A.1 after
``\\appendix``). Classes that number differently are rare and fall back on the
text matching in ``ingest/equations.py``.
"""
from __future__ import annotations

import gzip
import io
import posixpath
import re
import tarfile
import urllib.request
from typing import Any

from .arxiv import USER_AGENT, ArxivError

EPRINT = "https://arxiv.org/e-print"

MAX_DOWNLOAD = 60 * 1024 * 1024
MAX_UNPACKED = 120 * 1024 * 1024
MAX_TEX_FILE = 4 * 1024 * 1024
MAX_INLINE = 3000          # inline $…$ kept per paper (context lookup only)
CONTEXT_CHARS = 240

# Numbered environments; the value is how KaTeX should display the body.
NUMBERED = {
    "equation": None, "align": "aligned", "gather": "gathered",
    "flalign": "aligned", "alignat": "alignedat", "eqnarray": "eqnarray",
    "multline": "multline",
}
UNNUMBERED_DISPLAY = {"displaymath", "math"}  # \begin{math} is inline, see below
MULTI_ROW = {"align", "gather", "flalign", "alignat", "eqnarray"}


# --- fetching and unpacking --------------------------------------------------


def eprint_url(arxiv_id: str, version: int | None = None) -> str:
    return f"{EPRINT}/{arxiv_id}" + (f"v{version}" if version else "")


def fetch_eprint(arxiv_id: str, version: int | None = None, timeout: int = 60) -> bytes:
    req = urllib.request.Request(eprint_url(arxiv_id, version),
                                 headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = resp.read(MAX_DOWNLOAD + 1)
    except Exception as e:  # noqa: BLE001
        raise ArxivError(f"arXiv source request failed: {e}") from e
    if len(data) > MAX_DOWNLOAD:
        raise ArxivError("arXiv source is too large")
    return data


def _gunzip(data: bytes) -> bytes:
    """Decompress with a hard cap, so a gzip bomb can't fill memory."""
    out = bytearray()
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as gz:
        while True:
            chunk = gz.read(1 << 16)
            if not chunk:
                break
            out += chunk
            if len(out) > MAX_UNPACKED:
                raise ArxivError("arXiv source unpacks to more than the size limit")
    return bytes(out)


def _decode(raw: bytes) -> str:
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("latin-1")


def unpack(data: bytes) -> dict[str, str]:
    """The e-print's ``.tex`` files, path -> text. Empty if it has no source.

    An e-print is a gzipped tar, a gzipped single .tex file, a plain tar, or —
    when the authors uploaded only a PDF — a PDF.
    """
    if data[:5] == b"%PDF-":
        return {}
    if data[:2] == b"\x1f\x8b":
        data = _gunzip(data)
        if data[:5] == b"%PDF-":
            return {}

    files: dict[str, str] = {}
    try:
        tar = tarfile.open(fileobj=io.BytesIO(data), mode="r:")
    except tarfile.TarError:
        tar = None
    if tar is None:
        text = _decode(data[:MAX_TEX_FILE])
        return {"main.tex": text} if "\\" in text else {}

    total = 0
    with tar:
        for member in tar:
            # Regular files only: links and devices are never followed.
            if not member.isreg() or not member.name.lower().endswith(".tex"):
                continue
            if member.size > MAX_TEX_FILE:
                continue
            total += member.size
            if total > MAX_UNPACKED:
                break
            fh = tar.extractfile(member)
            if fh is None:
                continue
            name = posixpath.normpath(member.name.lstrip("/")).lstrip("./") or member.name
            files[name] = _decode(fh.read(MAX_TEX_FILE))
    return files


# --- TeX helpers -------------------------------------------------------------


def strip_comments(tex: str) -> str:
    """Drop ``%`` comments (an escaped ``\\%`` is text, not a comment)."""
    out = []
    for line in tex.split("\n"):
        m = re.search(r"(?<!\\)(?:\\\\)*%", line)
        out.append(line[: m.end() - 1] if m else line)
    return "\n".join(out)


def read_group(s: str, i: int) -> tuple[str, int] | None:
    """Read a ``{…}`` group starting at ``s[i]`` (after whitespace).

    Returns (inner text, index after the closing brace), or None.
    """
    while i < len(s) and s[i] in " \t\n":
        i += 1
    if i >= len(s) or s[i] != "{":
        return None
    depth = 0
    j = i
    while j < len(s):
        c = s[j]
        if c == "\\":
            j += 2
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return s[i + 1: j], j + 1
        j += 1
    return None


def _read_arg(s: str, i: int) -> tuple[str, int] | None:
    """A braced group, or a single control sequence (``\\newcommand\\x``)."""
    g = read_group(s, i)
    if g:
        return g
    m = re.compile(r"\s*(\\[A-Za-z@]+|\\.)").match(s, i)
    return (m.group(1), m.end()) if m else None


def resolve_document(files: dict[str, str]) -> tuple[str, str]:
    """(preamble, body) of the main file with ``\\input``/``\\include`` inlined.

    The main file is the one with ``\\begin{document}``. Inclusion is followed
    in document order (that order is what equation numbers depend on), to a
    fixed depth, and only to files inside the archive.
    """
    clean = {k: strip_comments(v) for k, v in files.items()}
    mains = [k for k, v in clean.items() if "\\begin{document}" in v]
    if not mains:
        joined = "\n".join(clean[k] for k in sorted(clean))
        return "", joined
    main = min(mains, key=lambda k: (k.count("/"), len(k)))
    base = posixpath.dirname(main)

    def find(name: str) -> str | None:
        name = name.strip()
        for cand in (name, name + ".tex"):
            for path in (posixpath.normpath(posixpath.join(base, cand)), posixpath.normpath(cand)):
                if path in clean:
                    return path
        return None

    inc = re.compile(r"\\(?:input|include|subfile)\s*\{([^}]*)\}|\\input\s+([^\s{}\\]+)")

    def expand(text: str, depth: int, seen: set[str]) -> str:
        if depth > 8:
            return text

        def repl(m: re.Match) -> str:
            path = find(m.group(1) or m.group(2) or "")
            if not path or path in seen:
                return ""
            return expand(clean[path], depth + 1, seen | {path})

        return inc.sub(repl, text)

    full = expand(clean[main], 0, {main})
    pre, sep, rest = full.partition("\\begin{document}")
    if not sep:
        return "", full
    body = rest.split("\\end{document}", 1)[0]
    return pre, body


# --- macros ------------------------------------------------------------------


def extract_macros(preamble: str, body: str = "") -> dict[str, str]:
    """Simple author macros, in the form KaTeX's ``macros`` option takes.

    ``\\newcommand``/``\\renewcommand``/``\\providecommand`` (with ``#n``
    arguments; an optional-argument default is dropped), argument-free
    ``\\def``, and ``\\DeclareMathOperator``. Anything fancier is skipped: an
    unrendered macro shows as red text in KaTeX, which is safe.
    """
    macros: dict[str, str] = {}
    text = preamble + "\n" + body
    cmd = re.compile(r"\\(newcommand|renewcommand|providecommand|DeclareMathOperator|def)(\*?)")
    for m in cmd.finditer(text):
        kind, star = m.group(1), m.group(2)
        i = m.end()
        if kind == "def":
            n = re.compile(r"\s*(\\[A-Za-z@]+)\s*").match(text, i)
            if not n or text[n.end(): n.end() + 1] != "{":
                continue  # \def with parameters: not supported
            grp = read_group(text, n.end())
            if grp:
                macros.setdefault(n.group(1), grp[0])
            continue
        name = _read_arg(text, i)
        if not name or not name[0].startswith("\\"):
            continue
        j = name[1]
        if kind == "DeclareMathOperator":
            grp = read_group(text, j)
            if grp:
                op = "\\operatorname*" if star else "\\operatorname"
                macros.setdefault(name[0], f"{op}{{{grp[0]}}}")
            continue
        n_args = re.compile(r"\s*\[(\d)\]").match(text, j)
        if n_args:
            j = n_args.end()
            default = re.compile(r"\s*\[[^\]]*\]").match(text, j)
            if default:
                j = default.end()
        grp = read_group(text, j)
        if grp and grp[0].strip():
            if kind == "providecommand":
                macros.setdefault(name[0].strip(), grp[0])
            else:
                macros[name[0].strip()] = grp[0]
    # Keep only macros whose name is a plain control word.
    return {k: v for k, v in macros.items() if re.fullmatch(r"\\[A-Za-z]+", k)}


# --- plain text around an equation (for locating it in the PDF) --------------

_DROP_WITH_ARG = re.compile(
    r"\\(?:cite[a-z]*|[cC]?ref|eqref|autoref|label|footnote|url|href|bibitem|"
    r"includegraphics|vspace|hspace)\*?(?:\[[^\]]*\])*\s*\{[^{}]*\}")


def plain_text(tex: str) -> str:
    """A rough de-TeX of prose, good enough to find the same words in a PDF."""
    t = re.sub(r"(?<!\\)\$[^$]*\$", " ", tex)          # inline maths
    t = re.sub(r"\\\(.*?\\\)", " ", t, flags=re.S)
    t = _DROP_WITH_ARG.sub(" ", t)
    t = re.sub(r"\\begin\{[^}]*\}|\\end\{[^}]*\}", " ", t)
    t = re.sub(r"\\[A-Za-z@]+\*?", " ", t)              # command names; args stay
    t = re.sub(r"[{}~]", " ", t)
    return re.sub(r"\s+", " ", t).strip()


# --- equations ---------------------------------------------------------------

_ROW_MARKERS = re.compile(r"\\(?:nonumber|notag)\b")
_TAG = re.compile(r"\\tag\*?\s*\{([^{}]*)\}")
# Counter commands authors use to number a row by hand (see _COUNTER_MACRO).
_COUNTER_CMD = re.compile(
    r"\\(?:addtocounter\s*\{equation\}\s*\{[^{}]*\}|(?:ref)?stepcounter\s*\{equation\})")


def _tag_number(tag: str, counter: _Counter) -> str:
    """A \\tag's printed number. ``\\tag{\\theequation}`` (the "number this
    row" idiom, after a manual counter step) takes the next number."""
    tag = tag.strip()
    return counter.next() if tag == "\\theequation" else tag
_LABEL = re.compile(r"\\label\s*\{([^{}]*)\}")


_ENV_TOKEN = re.compile(r"\\(begin|end)\s*\{[^{}]*\}")


def _split_rows(body: str) -> list[str]:
    """Split on ``\\\\`` at brace depth 0 and outside nested environments."""
    rows, depth, env, start, i = [], 0, 0, 0, 0
    while i < len(body):
        env_tok = _ENV_TOKEN.match(body, i)
        if env_tok:  # skip the whole \begin{name}, braces included
            env += 1 if env_tok.group(1) == "begin" else -1
            i = env_tok.end()
            continue
        c = body[i]
        if c == "\\" and body.startswith("\\\\", i):
            if depth == 0 and env == 0:
                rows.append(body[start:i])
                i += 2
                # \\[2pt] spacing argument
                m = re.compile(r"\s*\[[^\]]*\]").match(body, i)
                if m:
                    i = m.end()
                start = i
                continue
            i += 2
            continue
        if c == "\\":
            i += 2
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
        i += 1
    rows.append(body[start:])
    return [r for r in rows if r.strip()]


def _tidy(latex: str) -> str:
    latex = _LABEL.sub("", latex)
    latex = _ROW_MARKERS.sub("", latex)
    latex = _TAG.sub("", latex)
    latex = _COUNTER_CMD.sub("", latex)
    latex = re.sub(r"[ \t]*\n[ \t]*", " ", latex)
    return re.sub(r" {2,}", " ", latex).strip()


def _katex(env: str, body: str, args: str = "") -> str:
    """The body wrapped so KaTeX renders it as LaTeX would display it."""
    kind = NUMBERED.get(env)
    if kind == "aligned":
        return f"\\begin{{aligned}}{body}\\end{{aligned}}"
    if kind == "alignedat":
        return f"\\begin{{alignedat}}{{{args or '1'}}}{body}\\end{{alignedat}}"
    if kind == "gathered" or kind == "multline":
        return f"\\begin{{gathered}}{body}\\end{{gathered}}"
    if kind == "eqnarray":
        return f"\\begin{{array}}{{rcl}}{body}\\end{{array}}"
    return body


class _Counter:
    """LaTeX's equation counter, with the variations papers commonly use."""

    def __init__(self, per_section: bool):
        self.per_section = per_section
        self.section = 0
        self.appendix = False
        self.n = 0
        self.sub_parent: str | None = None
        self.sub_n = 0

    def new_section(self) -> None:
        self.section += 1
        if self.per_section:
            self.n = 0

    def start_appendix(self) -> None:
        self.appendix = True
        self.section = 0
        if self.per_section:
            self.n = 0

    def _prefix(self) -> str:
        if not self.per_section:
            return ""
        if self.appendix and self.section > 0:
            s = chr(ord("A") + self.section - 1)
        else:
            s = str(self.section)
        return f"{s}."

    def next(self) -> str:
        if self.sub_parent is not None:
            self.sub_n += 1
            return f"{self.sub_parent}{chr(ord('a') + self.sub_n - 1)}"
        self.n += 1
        return f"{self._prefix()}{self.n}"

    def begin_sub(self) -> None:
        self.n += 1
        self.sub_parent = f"{self._prefix()}{self.n}"
        self.sub_n = 0

    def end_sub(self) -> None:
        self.sub_parent = None


_ENV_NAMES = "|".join(sorted(set(NUMBERED) | UNNUMBERED_DISPLAY, key=len, reverse=True))
_SCAN = re.compile(
    # LaTeX accepts "\\end {equation}"; one real paper has it, and reading only
    # "\\end{equation}" there merged two equations and shifted every later
    # number by one.
    r"\\begin\s*\{(?P<env>" + _ENV_NAMES + r")(?P<star>\*?)\}"
    r"|\\begin\s*\{subequations\}|\\end\s*\{subequations\}"
    r"|\\(?:sub)*section\*?(?=[\s\[{])|\\appendix\b|\\chapter\*?(?=[\s\[{])"
    # The lookbehinds keep a `\\[3pt]` line break and an escaped `\$` from
    # opening maths.
    r"|(?<!\\)\\\[|(?<!\\)\$\$|(?<!\\)\\\(|(?<!\\)\$"
)


def extract_equations(body: str, *, per_section: bool = False) -> list[dict[str, Any]]:
    """Every equation in document order.

    Each item: ``{"id", "env", "display", "numbers", "label", "latex",
    "katex", "rows", "before", "after"}``. ``numbers`` lists the printed
    numbers in order (several for a multi-row environment); ``rows`` gives the
    per-row LaTeX for those, so one row can be copied on its own.
    """
    counter = _Counter(per_section)
    out: list[dict[str, Any]] = []
    n_inline = 0
    i = 0
    while True:
        m = _SCAN.search(body, i)
        if not m:
            break
        tok = re.sub(r"\s+", "", m.group(0)) if m.group(0).startswith("\\") else m.group(0)
        start = m.start()
        if tok.startswith("\\begin{subequations"):
            counter.begin_sub()
            i = m.end()
            continue
        if tok.startswith("\\end{subequations"):
            counter.end_sub()
            i = m.end()
            continue
        if tok.startswith("\\appendix"):
            counter.start_appendix()
            i = m.end()
            continue
        if tok.startswith("\\section") or tok.startswith("\\chapter"):
            if not tok.endswith("*"):
                counter.new_section()
            i = m.end()
            continue
        if tok.startswith("\\sub"):
            i = m.end()
            continue

        env = m.group("env")
        args = ""
        if env:
            star = bool(m.group("star"))
            end_re = re.compile(r"\\end\s*\{" + re.escape(env + ("*" if star else "")) + r"\}")
            end_m = end_re.search(body, m.end())
            if not end_m:
                i = m.end()
                continue
            j = end_m.start()
            inner_start = m.end()
            if env == "alignat":
                g = read_group(body, inner_start)
                if g:
                    args, inner_start = g[0], g[1]
            raw = body[inner_start:j]
            end = end_m.end()
            display = env != "math"
            numbered = env in NUMBERED and not star
        else:
            closers = {"\\[": "\\]", "$$": "$$", "\\(": "\\)", "$": "$"}
            close = closers[tok]
            if tok == "$":
                k = m.end()
                j = -1
                while True:
                    k = body.find("$", k)
                    if k < 0:
                        break
                    if body[k - 1] != "\\":
                        j = k
                        break
                    k += 1
            else:
                j = body.find(close, m.end())
            if j < 0:
                i = m.end()
                continue
            raw = body[m.end():j]
            end = j + len(close)
            env = {"\\[": "displaymath", "$$": "displaymath"}.get(tok, "inline")
            display = env == "displaymath"
            numbered = False
            if env == "inline":
                n_inline += 1
                if n_inline > MAX_INLINE or not raw.strip():
                    i = end
                    continue

        label_m = _LABEL.search(raw)
        rows_out: list[dict[str, str]] = []
        numbers: list[str] = []
        if env in MULTI_ROW:
            # Rows are split for starred environments too, so one row can be
            # matched and copied on its own; only numbered ones count.
            for row in _split_rows(raw):
                tag = _TAG.search(row)
                if tag:
                    num = _tag_number(tag.group(1), counter)
                elif _ROW_MARKERS.search(row) or not numbered:
                    num = ""
                else:
                    num = counter.next()
                if num:
                    numbers.append(num)
                rows_out.append({"number": num, "latex": _tidy(row)})
        elif display:
            # \tag prints in starred environments too (equation*, \[ \]).
            tag = _TAG.search(raw)
            if tag:
                numbers.append(_tag_number(tag.group(1), counter))
            elif numbered and not _ROW_MARKERS.search(raw):
                numbers.append(counter.next())

        latex = _tidy(raw)
        if not latex:
            i = end
            continue
        out.append({
            "id": len(out),
            "env": env,
            "display": display,
            "numbers": numbers,
            "label": label_m.group(1) if label_m else "",
            "latex": latex,
            "katex": _katex(env, latex, args),
            "rows": rows_out if len(rows_out) > 1 else [],
            "before": plain_text(body[max(0, start - CONTEXT_CHARS * 2): start])[-CONTEXT_CHARS:],
            "after": plain_text(body[end: end + CONTEXT_CHARS * 2])[:CONTEXT_CHARS],
        })
        i = end
    return out


def parse_source(files: dict[str, str]) -> dict[str, Any]:
    """Equations and macros from an unpacked e-print."""
    preamble, body = resolve_document(files)
    per_section = bool(re.search(
        r"\\numberwithin\s*\{equation\}\s*\{section\}"
        r"|\\counterwithin\s*\{equation\}\s*\{section\}", preamble))
    macros = extract_macros(preamble)
    return {
        "equations": extract_equations(
            expand_counter_macros(body, macros), per_section=per_section),
        "macros": macros,
        "files": len(files),
    }


_STRUCTURAL = re.compile(
    r"\\begin\s*\{(?:" + "|".join(sorted(set(NUMBERED) | UNNUMBERED_DISPLAY | {"subequations"}))
    + r")\*?\}|\\\[|\$\$")


def expand_counter_macros(body: str, macros: dict[str, str], passes: int = 3) -> str:
    """Inline author macros that make or number an equation.

    Two idioms hide equations from a parser that only reads environments:
    a macro that numbers one row by hand,
    ``\\newcommand{\\numberthis}{\\addtocounter{equation}{1}\\tag{\\theequation}}``
    (24 of the VAE paper's equations), and a macro that wraps the whole
    environment, ``\\newcommand{\\eqnnm}[2]{\\begin{equation}\\label{eq:#1}#2\\end{equation}}``
    (every equation in the Focal Loss paper). Only such macros are expanded;
    the rest stay as written, for KaTeX's ``macros``.
    """
    wanted = {
        name: value for name, value in macros.items()
        if _COUNTER_CMD.search(value) or _TAG.search(value) or _STRUCTURAL.search(value)
    }
    for _ in range(passes):
        changed = False
        for name, value in wanted.items():
            n_args = max((int(d) for d in re.findall(r"#(\d)", value)), default=0)
            pattern = re.compile(re.escape(name) + r"(?![A-Za-z@])")
            out, i = [], 0
            for m in pattern.finditer(body):
                if m.start() < i:
                    continue
                j, args = m.end(), []
                for _k in range(n_args):
                    g = read_group(body, j)
                    if not g:
                        break
                    args.append(g[0])
                    j = g[1]
                if len(args) < n_args:
                    continue  # not called the way it was defined: leave it
                text = value
                for k, a in enumerate(args, start=1):
                    text = text.replace(f"#{k}", a)
                out.append(body[i:m.start()])
                out.append(text)
                i = j
                changed = True
            if out:
                out.append(body[i:])
                body = "".join(out)
        if not changed:
            break
    return body
