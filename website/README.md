# monallab.com

The landing page for MonalLab, published to GitHub Pages by
`.github/workflows/pages.yml` whenever `website/` changes on `master`.

- `index.html` is self-contained (inline CSS, no JavaScript, no external requests).
- `fonts/` is Inter, copied from `frontend/vendor/inter/` (SIL OFL 1.1, see `fonts/LICENSE.txt`).
- `assets/` holds the logo, favicon and screenshots. The screenshots come from
  the sample library (`monal seed`); retake them from a seeded project when the UI changes.
- `CNAME` sets the custom domain.

Preview locally: `python -m http.server -d website 8000`.
