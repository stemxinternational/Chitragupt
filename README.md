# Chitragupt

Search scholarly article records across several literature services, compare results in a spreadsheet-style table, and export them as CSV. Chitragupt runs locally in your browser; searches go directly from its local server to the selected public source APIs.

## Start Chitragupt

1. Install Node.js 20 or newer.
2. Open a terminal in this folder.
3. Run `node server.mjs`.
4. Visit http://127.0.0.1:4173.

There are no package installs. Set `PORT` to use another local port.

## Hostinger deployment

The live Hostinger site is configured as PHP/HTML. The browser page calls `/api/search`, `/api/config`, and `/api/email`; `.htaccess` routes these paths to `api/index.php`, which requests scholarly metadata server-side and returns JSON. Keep the Git deployment scoped to `chitragupt.stemxmedia.com`; do not change other domains. Saved searches are stored in the current browser. Cross-device saved searches require user accounts and database-backed ownership, which are not configured in this release.

The standalone uploaded-sheet Email checker has been removed. Article author email lookup and article-results filtering remain available. For local development, the Node.js server in this repository exposes the same API routes. In Hostinger, the PHP router provides those routes on the existing PHP/HTML site.

## Search sources

The interface includes these research services:

- PubMed: NCBI E-utilities.
- Europe PMC: Europe PMC REST API.
- OpenAlex: OpenAlex Works API. Basic searching works without a key; a free key raises the usage allowance and supports cursor paging.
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

- ERIC: Education Resources Information Center API. No API key required.
- DBLP: Computer science bibliography search API. No API key required.
- INSPIRE-HEP: High-energy physics literature API. No API key required.
- OSTI.gov: U.S. Department of Energy research records API. No API key required.
- PubAg: USDA National Agricultural Library publications API. Requires a Data.gov API key.
- NASA ADS: Astrophysics Data System search API. Requires an ADS API token.
- IEEE Xplore: IEEE Metadata Search API. Requires an IEEE developer API key.
- Springer Nature: Springer Nature Meta API v2. Requires a Springer Nature API key.
- Unpaywall: optional open-access route used during DOI email lookup. Requires a contact email.

The app removes duplicate records across selected services using DOI, then normalized title, publication year, and first author. A search batch can collect up to 500 records across selected sources. Results can be paged at 50, 100, or 500 rows. Remaining provider counts are estimates because different sources can contain overlapping records. Some sources have smaller service limits, or require keys and publisher access. API keys are never stored in the browser or committed to the repository.

### Configure optional API keys

Set these variables in the local shell before starting server.mjs, or in the PHP environment for the Hostinger site:

- OPENALEX_API_KEY (optional; improves usage limits)
- CORE_API_KEY
- PLOS_API_KEY
- ELSEVIER_API_KEY
- SEMANTIC_SCHOLAR_API_KEY (optional)
- UNPAYWALL_EMAIL (optional)
- PUBAG_API_KEY
- NASA_ADS_API_TOKEN
- IEEE_XPLORE_API_KEY
- SPRINGER_NATURE_API_KEY
- CHITRAGUPT_CONTACT_EMAIL (optional, recommended for Crossref and NCBI API identification)

Without a required key, the source remains visible and is marked as needing a key. Add keys through the hosting environment settings. Do not put real keys in .env.example or commit them.

## Search collection and pagination

Chitragupt collects records independently from every selected provider. The per-source collection depth is selected in the interface: Quick (300 per source), Comprehensive (500), Deep (1,000), or Maximum (2,500). Requests use provider-compatible pages; a single global 500-record budget is not divided across all selected sources.

The browser automatically requests successive pages for each selected source until its per-source target is reached or the provider reports that no more results are available. The Continue Search control extends the configured collection target by another 500 records per source. This is still subject to each provider's API access, page limits, rate limits, query semantics, and availability; it does not guarantee that every record in a provider's entire catalogue is accessible.

OpenAlex uses cursor paging when an API key is configured. Without a key, page-number retrieval is supported but limited to 10,000 results. Crossref, OpenAIRE, and DataCite use their cursor pagination where supported. Other providers use their native page or offset parameters and their documented request-size ceilings.

The Collection Audit reports, per provider, the provider-reported total (when supplied), raw rows received, parsed records, records retained as new unique articles, duplicates merged, pages fetched, and whether additional results may remain. Provider totals overlap and should not be summed to estimate unique papers. A provider total is not proof that every record is retrievable through that API.

The deduplication layer prioritizes normalized DOI, PMID, PMCID, arXiv identifiers, and OSTI record identifiers, then falls back to normalized title, publication year, and first author. When records merge, Chitragupt retains source references so that the individual provider origins are not lost.

## Article email lookup

Article email lookup checks public article pages and open full text. It returns every valid public email address it finds. An author name is shown beside an email only when the publisher's metadata explicitly links them; otherwise the email is retained with the author field blank. The app does not infer names from email text. Publisher blocks, missing metadata, and access limits can leave an article without a public email.

Article lookup accepts public HTTPS pages only and pins the checked host to a public IP address. Cross-origin API calls are disabled. Search endpoints allow up to 90 requests per IP per minute, and article email lookup allows up to 600 per IP every five minutes. Both servers coordinate provider request pacing. Successful source API responses are cached for ten minutes. CSV values that could be read as spreadsheet formulas are exported as text.

## Coverage

These sources provide broad scholarly metadata, but no single search covers every publisher, journal, or article. ScienceDirect requires separate authorization. Article-page emails depend on each publisher's public page markup and may not be available through an API or page.



