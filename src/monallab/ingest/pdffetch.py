"""Fetch the missing PDF of a paper already in the library (#113).

A paper can be in the library without its PDF: the samples `monal seed` adds,
a citation added as metadata only, a PDF moved to the trash. When the paper
says where a free copy lives, one click fetches it:

* an arXiv id (stored, or in its DOI such as 10.48550/arXiv.1706.03762): the
  PDF from arxiv.org, at the newest version, which is recorded so the update
  check (#66) knows what you have;
* otherwise its DOI: OpenAlex's open-access copy, when it has one.

Like the arXiv update check, nothing here runs unless you ask. The bytes are
written to disk as untrusted data and never executed; a response that isn't a
PDF is refused and nothing is kept.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from . import arxiv, openalex


class FetchError(RuntimeError):
    """No PDF could be fetched; the message says why, for the person asking."""


def can_fetch(paper: Any) -> bool:
    """Whether there is anywhere to look: an arXiv id or a DOI."""
    return bool(arxiv.extract_id(paper)[0] or (getattr(paper, "doi", "") or "").strip())


# An arXiv copy named by URL, as OpenAlex lists them: arxiv.org/abs/1607.00653.
_ARXIV_URL = re.compile(
    r"arxiv\.org/(?:abs|pdf)/((?:\d{4}\.\d{4,5})|(?:[a-z-]+/\d{7}))(?:v(\d+))?", re.I)


def _arxiv_candidate(arxiv_id: str, have: int | None) -> tuple[str, str, dict[str, Any]]:
    try:
        info = arxiv.latest(arxiv_id)
        arxiv_id, version = info["arxiv_id"], info["version"]
    except arxiv.ArxivError:
        version = have  # arXiv's API is down: the unversioned URL is the newest
    return ("arXiv", arxiv.pdf_url(arxiv_id, version),
            {"arxiv_id": arxiv_id, "arxiv_version": version})


def _work_urls(work: dict[str, Any]) -> list[str]:
    """Every copy of a work OpenAlex knows, as PDF links, likeliest first.

    The "best" open-access location is often a publisher's landing page or
    refuses scripts (403), while the same paper sits in PubMed Central or a
    university repository; a landing page that is itself a .pdf counts too.
    """
    locs = [work.get("best_oa_location") or {}] + list(work.get("locations") or [])
    urls = [loc.get("pdf_url") for loc in locs]
    urls += [loc.get("landing_page_url") for loc in locs
             if str(loc.get("landing_page_url") or "").lower().split("?")[0].endswith(".pdf")]
    urls.append((work.get("open_access") or {}).get("oa_url"))
    return [u for u in urls if u]


def _candidates(paper: Any, extra_urls: tuple[str, ...] = ()):
    """Where a free PDF may be, best first: (source, url, what to record).

    A generator, so OpenAlex is only asked when arXiv and the links already
    known didn't work out. Raises OpenAlexError if that lookup fails.
    """
    arxiv_id, have = arxiv.extract_id(paper)
    if arxiv_id:
        yield _arxiv_candidate(arxiv_id, have)
    for url in extra_urls:
        if url:
            yield ("OpenAlex", url, {})
    doi = (getattr(paper, "doi", "") or "").strip()
    if not doi:
        return
    work = openalex.work_by_doi(doi)
    if not work:
        return
    urls = _work_urls(work)
    if not arxiv_id:
        # A copy on arXiv beats the others: a stable link, and versions we can track.
        for url in urls:
            m = _ARXIV_URL.search(url)
            if m:
                yield _arxiv_candidate(m.group(1), int(m.group(2)) if m.group(2) else None)
                break
    for url in urls:
        yield ("OpenAlex", url, {})


def fetch(paper: Any, dest: Path, extra_urls: tuple[str, ...] = ()) -> dict[str, Any]:
    """Download the paper's PDF to `dest`. Raises FetchError with the reason.

    `extra_urls` are links already known for it (a fresh OpenAlex record's),
    tried after arXiv and before asking OpenAlex again. Downloads to a
    temporary file first, so a failure never leaves a partial PDF where the
    reader would open it. Updates `paper` (source_pdf, and the arXiv id and
    version) but doesn't save it: the caller does.
    """
    if dest.exists():
        raise FetchError("this paper already has its PDF")
    if not (can_fetch(paper) or any(extra_urls)):
        raise FetchError("no arXiv id or DOI to look it up by")

    tmp = dest.with_suffix(".download")
    reasons: list[str] = []
    tried: set[str] = set()
    try:
        for source, url, record in _candidates(paper, extra_urls):
            if url in tried:
                continue
            tried.add(url)
            try:
                openalex.download_pdf(url, tmp)
            except openalex.OpenAlexError as e:
                tmp.unlink(missing_ok=True)
                reasons.append(f"{source}: {e}")
                continue
            tmp.replace(dest)
            paper.source_pdf = dest.name
            for key, value in record.items():
                if value:
                    setattr(paper, key, value)
            return {"source": source, "url": url}
    except openalex.OpenAlexError as e:
        if not reasons:
            raise FetchError(f"could not reach OpenAlex ({e})") from e
        reasons.append(f"OpenAlex: {e}")
    if not reasons:
        raise FetchError("no open-access copy is known for this DOI")
    raise FetchError("download failed — " + "; ".join(reasons))
