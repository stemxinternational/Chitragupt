# Chitragupt

Search scholarly article records across several literature services, compare results in a spreadsheet-style table, and export them as CSV. Chitragupt runs locally in your browser; searches go directly from its local server to the selected public source APIs.

## Start Chitragupt

1. Install Node.js 20 or newer.
2. Open a terminal in this folder.
3. Run `node server.mjs`.
4. Visit http://127.0.0.1:4173.

There are no package installs. Set `PORT` to use another local port.

## Hostinger deployment

The live Hostinger site is configured as PHP/HTML. The browser page calls `/api/search`, `/api/config`, and `/api/email`; `.htaccess` routes these paths to `api/index.php`, which requests scholarly metadata server-side and returns JSON. Keep the Git deployment scoped to `chitragupt.stemxmedia.com`; do not change other domains. The PHP endpoint uses the existing hosting environment and does not require a database for one-off searches. A database can be added later for saved searches or shared history.

For local development, the Node.js server in this repository exposes the same API routes. In Hostinger, the PHP router provides those routes on the existing PHP/HTML site.

## Search sources

- PubMed — NCBI E-utilities.
- Europe PMC — Europe PMC REST API.
- OpenAlex — OpenAlex Works API.
- Crossref — Crossref REST API.
- MDPI — Crossref records with MDPI's DOI prefix; these are also returned under MDPI when selected.
- Semantic Scholar — Academic Graph paper search. An optional `SEMANTIC_SCHOLAR_API_KEY` can be set to raise service limits.
- arXiv — arXiv Atom API, including preprints.
- OpenAIRE — Graph API v4 search across publications and other research outputs.
- ScienceDirect — requires an authorized Elsevier API key and suitable entitlement. Set `ELSEVIER_API_KEY` before starting; an API key alone may not grant access.

Select any combination of sources and publication years. Each selected source returns up to 100 records per search, so the total depends on source coverage and duplicates. DOI matches are combined into one row. The table supports 50, 100, or 500 rows per page; the CSV download exports all search results, or every selected row across pages.

## Article email lookup

Use **Check article page** on a row to check the linked public article page's HTML for published contact metadata: author-email meta tags, `mailto:` links, JATS email elements, and email text in page source. It does not guess addresses. Publishers may omit or block these details, so some checks will return no email. Results found this way are included in the CSV.

## Coverage

These sources provide broad scholarly metadata, but no single search covers every publisher, journal, or article. ScienceDirect requires separate authorization. Article-page emails depend on each publisher's public page markup and may not be available through an API or page.



