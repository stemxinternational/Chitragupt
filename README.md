# Chitragupt

Search scholarly article records across several literature services, compare results in a spreadsheet-style table, and export them as CSV. Chitragupt runs locally in your browser; searches go directly from its local server to the selected public source APIs.

## Start Chitragupt

1. Install Node.js 20 or newer.
2. Open a terminal in this folder.
3. Run `node server.mjs`.
4. Visit http://127.0.0.1:4173.

There are no package installs. Set `PORT` to use another local port.

## Hostinger deployment

The live Hostinger site is configured as PHP/HTML. The browser page calls `/api/search`, `/api/config`, `/api/email`, and `/api/validate-emails`; `.htaccess` routes these paths to `api/index.php`, which requests scholarly metadata server-side and returns JSON. Keep the Git deployment scoped to `chitragupt.stemxmedia.com`; do not change other domains. The PHP endpoint uses the existing hosting environment and does not require a database for one-off searches. A database can be added later for saved searches or shared history.

The Email checker accepts CSV and TSV files (up to 5 MB and 10,000 contact rows). It reads the uploaded file in the browser, detects an Email/e-mail column or infers one from sample rows, and shows the original row data grouped by result status. The checker can match addresses against the browser's imported hard-bounce list and export the result as CSV. The built-in `/api/validate-emails` endpoint accepts up to 500 email addresses per POST and checks address format plus MX/A/AAAA DNS records. A found mail domain does not prove that a specific mailbox exists or can receive mail; this endpoint does not perform mailbox-level SMTP verification and does not integrate a verification vendor.

For local development, the Node.js server in this repository exposes the same API routes. In Hostinger, the PHP router provides those routes on the existing PHP/HTML site.

## Search sources

The interface includes these research services:

- PubMed: NCBI E-utilities.
- Europe PMC: Europe PMC REST API.
- OpenAlex: OpenAlex Works API. Requires a free API key.
- Crossref: Crossref REST API.
- MDPI: Crossref records with MDPI's DOI prefix.
- Semantic Scholar: Academic Graph paper search. An optional API key can improve request limits.
- arXiv: arXiv Atom API.
- OpenAIRE: Graph API v4.
- bioRxiv and medRxiv: Crossref posted-record metadata matched to each preprint server.
- DOAJ: Directory of Open Access Journals article API.
- DataCite: DOI metadata API, filtered to research publication records.
- Zenodo: published research records.
- PLOS: PLOS Search API. Requires an API key and displays the required source credit with results.
- CORE: CORE discovery API. Requires an API key.
- ScienceDirect: Elsevier Search API. Requires an API key and suitable entitlement.
- Unpaywall: optional open-access route used during DOI email lookup. Requires a contact email.

The app removes duplicate records across selected services using DOI, then title matching. A search batch can collect up to 500 records across selected sources. Results can be paged at 50, 100, or 500 rows. Some sources have smaller service limits, or require keys and publisher access. API keys are never stored in the browser or committed to the repository.

### Configure optional API keys

Set these variables in the local shell before starting server.mjs, or in the PHP environment for the Hostinger site:

- OPENALEX_API_KEY
- CORE_API_KEY
- PLOS_API_KEY
- ELSEVIER_API_KEY
- SEMANTIC_SCHOLAR_API_KEY (optional)
- UNPAYWALL_EMAIL (optional)

Without a required key, the source remains visible and is marked as needing a key. Add keys through the hosting environment settings. Do not put real keys in .env.example or commit them.

## Article email lookup

Use **Check article page** on a row to check the linked public article page's HTML for published contact metadata: author-email meta tags, `mailto:` links, JATS email elements, and email text in page source. It does not guess addresses. Publishers may omit or block these details, so some checks will return no email. Results found this way are included in the CSV.

## Coverage

These sources provide broad scholarly metadata, but no single search covers every publisher, journal, or article. ScienceDirect requires separate authorization. Article-page emails depend on each publisher's public page markup and may not be available through an API or page.



