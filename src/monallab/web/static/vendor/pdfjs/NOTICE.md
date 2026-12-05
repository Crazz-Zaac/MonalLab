# Vendored: PDF.js

- **Project:** [PDF.js](https://github.com/mozilla/pdf.js) by Mozilla
- **Version:** 3.11.174
- **License:** Apache License 2.0 (permissive — compatible with MonalLab's MIT)
- **Files:** `pdf.min.js`, `pdf.worker.min.js`

Vendored (rather than loaded from a CDN) so the local reading UI works fully
offline — MonalLab is a local-first tool and must not depend on network access
to render a PDF. To update, replace both files with a matching pair from the
same PDF.js release and bump the version above.
