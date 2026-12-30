# monallab.com

The landing page for MonalLab, published to GitHub Pages by
`.github/workflows/pages.yml` whenever `website/` changes on `master`.

- `index.html` is self-contained (inline CSS, no JavaScript, no external requests).
- `fonts/` holds the app's own fonts, copied from `frontend/vendor/`: IBM Plex Sans
  for the text and STIX Two Text for headings and quoted highlights (both SIL OFL 1.1,
  each with its `LICENSE.txt`). Only the Latin and Latin Extended files the page uses.
- The colours are the app's light theme (`frontend/style.css`); keep them in step
  when the app's palette changes.
- `assets/` holds the logo, favicon and screenshots. The screenshots come from
  the sample library (`monal seed`); retake them from a seeded project when the UI changes.
- `assets/og-image.jpg` is the link preview (Open Graph and Twitter cards): a JPEG at
  1200×630, since Facebook ignores WebP there. It is made from `scripts/og-card.html`
  (the logo, the headline and the Papers screenshot); retake it with the screenshots.
  After deploying a new one, ask Facebook's Sharing Debugger to "Scrape Again".
- `CNAME` sets the custom domain.

Preview locally: `python -m http.server -d website 8000`.
