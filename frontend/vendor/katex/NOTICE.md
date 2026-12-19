# Vendored: KaTeX

- **Project:** [KaTeX](https://github.com/KaTeX/KaTeX) by Khan Academy and contributors
- **Version:** 0.19.1
- **License:** MIT (see `LICENSE.txt`)
- **Files:** `katex.min.js`, `katex.min.css`, `fonts/*.woff2`

Renders the LaTeX of equation highlights (#64). Vendored, not loaded from a
CDN, so equations render offline like everything else in the reader.

Only the woff2 fonts are included: every browser the reader supports loads
woff2, so the stylesheet's woff/ttf fallbacks are never requested. To update,
replace the two files and the fonts from the same release's `dist/` and bump
the version above.
