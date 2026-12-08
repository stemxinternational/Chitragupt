import http from 'node:http';
import { resolve4, resolve6, resolveMx } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';

const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const MAX_PER_SOURCE = 100;
const ELSEVIER_KEY = process.env.ELSEVIER_API_KEY || '';
const SEMANTIC_SCHOLAR_KEY = process.env.SEMANTIC_SCHOLAR_API_KEY || '';
const OPENALEX_API_KEY = process.env.OPENALEX_API_KEY || '';
const CORE_API_KEY = process.env.CORE_API_KEY || '';
const PLOS_API_KEY = process.env.PLOS_API_KEY || '';
const UNPAYWALL_EMAIL = process.env.UNPAYWALL_EMAIL || '';

const cleanTitle = value => Array.isArray(value) ? value[0] || '' : String(value || '');
const doiUrl = value => value ? `https://doi.org/${String(value).replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')}` : '';
const yearOf = value => {
  const match = String(value || '').match(/\b(1[5-9]\d{2}|20\d{2})\b/);
  return match ? Number(match[1]) : null;
};
const authorList = value => (Array.isArray(value) ? value : []).map(a => {
  if (typeof a === 'string') return a.trim();
  return [a?.given, a?.family].filter(Boolean).join(' ') || a?.name || a?.fullName || '';
}).filter(Boolean);
const withTimeout = async (url, options = {}) => {
  const host = new URL(url).hostname;
  const timeoutMs = host === 'www.ebi.ac.uk' ? 60000 : 35000;
  let response;
  try {
    response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'Chitragupt/1.0 (local scholarly metadata search)', ...(options.headers || {}) } });
  } catch (error) {
    const reason = error.cause?.code || error.cause?.message || error.message;
    if (error.name === 'TimeoutError' || error.name === 'AbortError') throw new Error(`${host} timed out after ${Math.round(timeoutMs / 1000)} seconds. Try again or deselect this source.`);
    throw new Error(`Could not connect to ${host} (${reason}). Check internet access and try again.`);
  }
  if (!response.ok) {
    if (response.status === 429) throw new Error(`${host} is rate-limiting requests. Wait briefly, then try again.`);
    let detail = '';
    try { const body = await response.clone().json(); detail = body.message || body.error || ''; } catch {}
    throw new Error(`${host} returned HTTP ${response.status}${detail ? `: ${String(detail).slice(0, 220)}` : ''}.`);
  }
  return response;
};
const getJSON = async (url, options) => (await withTimeout(url, options)).json();
const formatRecord = ({ title, authors = [], email = '', source, year, journal = '', doi = '', url = '' }) => ({
  title: cleanTitle(title), authors: authorList(authors), email: email || '', source,
  year: Number(year) || yearOf(year) || null, journal: cleanTitle(journal), doi,
  url: url || doiUrl(doi)
});

async function searchPubMed(q, from, to) {
  const search = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi');
  search.search = new URLSearchParams({ db: 'pubmed', term: q, mindate: `${from}/01/01`, maxdate: `${to}/12/31`, datetype: 'pdat', retmax: String(MAX_PER_SOURCE), retmode: 'json', sort: 'relevance' }).toString();
  const ids = (await getJSON(search)).esearchresult?.idlist || [];
  if (!ids.length) return [];
  const summary = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi');
  summary.search = new URLSearchParams({ db: 'pubmed', id: ids.join(','), retmode: 'json' }).toString();
  const data = await getJSON(summary);
  return ids.map(id => {
    const item = data.result?.[id] || {};
    const doi = item.articleids?.find(x => x.idtype === 'doi')?.value || String(item.elocationid || '').match(/doi:\s*(\S+)/i)?.[1] || '';
    return formatRecord({ title: item.title, authors: item.authors?.map(a => a.name), source: 'PubMed', year: yearOf(item.pubdate), journal: item.fulljournalname, doi, url: `https://pubmed.ncbi.nlm.nih.gov/${id}/` });
  }).filter(r => r.title);
}

async function searchEuropePmc(q, from, to) {
  const url = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
  url.search = new URLSearchParams({ query: `(${q}) AND FIRST_PDATE:[${from}-01-01 TO ${to}-12-31]`, format: 'json', pageSize: String(MAX_PER_SOURCE), resultType: 'lite' }).toString();
  const rows = (await getJSON(url)).resultList?.result || [];
  return rows.map(item => {
    const authors = item.authorList?.author;
    return formatRecord({ title: item.title, authors: Array.isArray(authors) ? authors.map(a => a.fullName || a.lastName) : String(item.authorString || '').split(/,\s*/), source: 'Europe PMC', year: yearOf(item.firstPublicationDate || item.pubYear), journal: item.journalTitle, doi: item.doi, url: item.pmid ? `https://europepmc.org/article/MED/${item.pmid}` : item.pmcid ? `https://europepmc.org/article/PMC/${item.pmcid}` : doiUrl(item.doi) });
  }).filter(r => r.title);
}

async function searchOpenAlex(q, from, to) {
  if (!OPENALEX_API_KEY) throw new Error('OpenAlex requires a free API key. Configure OPENALEX_API_KEY.');
  const url = new URL('https://api.openalex.org/works');
  url.search = new URLSearchParams({ search: q, api_key: OPENALEX_API_KEY, filter: `from_publication_date:${from}-01-01,to_publication_date:${to}-12-31`, per_page: String(MAX_PER_SOURCE), select: 'id,doi,title,publication_year,authorships,primary_location,best_oa_location' }).toString();
  const rows = (await getJSON(url)).results || [];
  return rows.map(item => formatRecord({ title: item.title, authors: item.authorships?.map(a => a.author?.display_name), source: 'OpenAlex', year: item.publication_year, journal: item.primary_location?.source?.display_name, doi: item.doi, url: item.doi || item.best_oa_location?.landing_page_url || item.best_oa_location?.pdf_url || item.primary_location?.landing_page_url || item.id })).filter(r => r.title);
}

async function searchCrossref(q, from, to, includeMdpi) {
  const url = new URL('https://api.crossref.org/works');
  url.search = new URLSearchParams({ query: q, filter: `from-pub-date:${from}-01-01,until-pub-date:${to}-12-31,type:journal-article`, rows: String(MAX_PER_SOURCE), select: 'DOI,title,author,published,published-print,published-online,container-title,publisher,URL,type' }).toString();
  const rows = (await getJSON(url)).message?.items || [];
  const out = [];
  for (const item of rows) {
    const doi = item.DOI || '';
    const isMdpi = /^10\.3390\//i.test(doi);
    out.push(formatRecord({ title: item.title, authors: item.author, source: 'Crossref', year: item.published?.['date-parts']?.[0]?.[0] || item['published-online']?.['date-parts']?.[0]?.[0] || item['published-print']?.['date-parts']?.[0]?.[0], journal: item['container-title']?.[0] || item.publisher, doi, url: item.URL || doiUrl(doi) }));
    if (includeMdpi && isMdpi) out.push(formatRecord({ title: item.title, authors: item.author, source: 'MDPI', year: item.published?.['date-parts']?.[0]?.[0] || item['published-online']?.['date-parts']?.[0]?.[0] || item['published-print']?.['date-parts']?.[0]?.[0], journal: item['container-title']?.[0] || 'MDPI', doi, url: item.URL || doiUrl(doi) }));
  }
  return out.filter(r => r.title);
}

async function searchScienceDirect(q, from, to) {
  if (!ELSEVIER_KEY) throw new Error('An Elsevier API key is not configured.');
  const url = new URL('https://api.elsevier.com/content/search/scidir');
  url.search = new URLSearchParams({ query: `(${q}) AND PUBYEAR > ${from - 1} AND PUBYEAR < ${to + 1}`, count: String(MAX_PER_SOURCE), start: '0', view: 'STANDARD' }).toString();
  const data = await getJSON(url, { headers: { 'X-ELS-APIKey': ELSEVIER_KEY, Accept: 'application/json' } });
  const rows = data['search-results']?.entry || [];
  return rows.map(item => {
    const link = item.link?.find(x => x['@ref'] === 'scidir')?.['@href'] || item.link?.[0]?.['@href'] || '';
    const authors = item.authors?.author ? (Array.isArray(item.authors.author) ? item.authors.author : [item.authors.author]).map(a => a.$ || a['$']) : item['dc:creator'] ? [item['dc:creator']] : [];
    return formatRecord({ title: item['dc:title'], authors, source: 'ScienceDirect', year: yearOf(item['prism:coverDate']), journal: item['prism:publicationName'], doi: item['prism:doi'], url: link });
  }).filter(r => r.title);
}

async function searchSemanticScholar(q, from, to) {
  const url = new URL('https://api.semanticscholar.org/graph/v1/paper/search');
  url.search = new URLSearchParams({ query: q, year: `${from}-${to}`, limit: String(MAX_PER_SOURCE), fields: 'title,authors,year,venue,externalIds,url,publicationDate' }).toString();
  const data = await getJSON(url, { headers: SEMANTIC_SCHOLAR_KEY ? { 'x-api-key': SEMANTIC_SCHOLAR_KEY } : {} });
  return (data.data || []).map(item => formatRecord({ title: item.title, authors: item.authors?.map(a => a.name), source: 'Semantic Scholar', year: item.year, journal: item.venue, doi: item.externalIds?.DOI, url: item.url || doiUrl(item.externalIds?.DOI) })).filter(r => r.title);
}

function decodeXml(value = '') {
  return value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}
async function searchArxiv(q, from, to) {
  const url = new URL('https://export.arxiv.org/api/query');
  const query = `all:${q} AND submittedDate:[${from}01010000 TO ${to}12312359]`;
  url.search = new URLSearchParams({ search_query: query, start: '0', max_results: String(MAX_PER_SOURCE), sortBy: 'relevance', sortOrder: 'descending' }).toString();
  const xml = await (await withTimeout(url, { headers: { Accept: 'application/atom+xml' } })).text();
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, entry]) => {
    const tag = name => decodeXml(entry.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`))?.[1]?.replace(/<[^>]+>/g, '').trim() || '');
    const authors = [...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>\s*<\/author>/g)].map(([, name]) => decodeXml(name));
    const link = tag('id');
    return formatRecord({ title: tag('title').replace(/\s+/g, ' '), authors, source: 'arXiv', year: yearOf(tag('published')), journal: 'arXiv preprint', doi: '', url: link });
  }).filter(r => r.title);
}

async function searchOpenAire(q, from, to) {
  const url = new URL('https://api.openaire.eu/graph/v4/research-products');
  url.search = new URLSearchParams({ search: q, filter: `type:publication,fromPublicationYear:${from},toPublicationYear:${to}`, page: '1', page_size: String(MAX_PER_SOURCE) }).toString();
  const items = (await getJSON(url)).results || [];
  return items.map(item => {
    const ids = [...(item.pids || []), ...(item.identifiers || [])];
    const doi = ids.find(x => String(x.scheme || x.type || '').toLowerCase() === 'doi')?.value || item.doi || '';
    const names = (item.authors || item.contributors || []).map(a => a.fullName || a.name || [a.given, a.family].filter(Boolean).join(' '));
    const link = item.instances?.find(x => x.urls?.[0])?.urls?.[0] || doiUrl(doi) || item.url || '';
    return formatRecord({ title: item.title?.value || item.title || item.mainTitle || '', authors: names, source: 'OpenAIRE', year: yearOf(item.date || item.publicationDate || item.year), journal: item.journal?.name || item.venue || item.publisher, doi, url: link });
  }).filter(r => r.title);
}


async function searchDoaj(q, from, to) {
  const query = `(${q}) AND bibjson.year:[${from} TO ${to}]`;
  const url = 'https://doaj.org/api/v4/search/articles/' + encodeURIComponent(query) + '?' + new URLSearchParams({ page: '1', pageSize: String(MAX_PER_SOURCE) });
  const data = await getJSON(url);
  return (data.results || []).map(row => {
    const item = row.bibjson || row, doi = item.identifier?.find(x => String(x.type).toLowerCase() === 'doi')?.id || '';
    const link = item.link?.find(x => /fulltext|html/i.test(x.type || ''))?.url || '';
    return formatRecord({ title: item.title, authors: item.author?.map(x => x.name), source: 'DOAJ', year: item.year, journal: item.journal?.title, doi, url: link || doiUrl(doi) });
  }).filter(x => x.title);
}

async function searchCore(q, from, to) {
  if (!CORE_API_KEY) throw new Error('CORE requires an API key. Configure CORE_API_KEY.');
  const url = new URL('https://api.core.ac.uk/v3/search/outputs');
  url.search = new URLSearchParams({ q: `${q} AND yearPublished:[${from} TO ${to}]`, limit: String(Math.min(100, MAX_PER_SOURCE)), offset: '0' });
  const data = await getJSON(url, { headers: { Authorization: `Bearer ${CORE_API_KEY}` } });
  return (data.results || []).map(item => {
    const authors = (item.authors || []).map(a => typeof a === 'string' ? a : a.name || a.fullName || '');
    const doi = item.identifiers?.find(x => String(x.type).toLowerCase() === 'doi')?.identifier || item.doi || '';
    return formatRecord({ title: item.title, authors, source: 'CORE', year: item.yearPublished || item.year, journal: item.journals?.[0]?.title || item.publisher, doi, url: item.downloadUrl || item.sourceFulltextUrls?.[0] || doiUrl(doi) });
  }).filter(x => x.title);
}

async function searchDataCite(q, from, to) {
  const url = new URL('https://api.datacite.org/dois');
  url.search = new URLSearchParams({ query: `(${q}) AND publicationYear:[${from} TO ${to}]`, 'page[size]': String(Math.min(100, MAX_PER_SOURCE)), 'page[number]': '1' }).toString();
  const data = await getJSON(url);
  return (data.data || []).map(row => {
    const item = row.attributes || {}, type = String(item.types?.resourceTypeGeneral || '');
    if (type && !/journal.?article|preprint|conference.?paper|text/i.test(type)) return null;
    const authors = (item.creators || []).map(a => a.name || [a.givenName, a.familyName].filter(Boolean).join(' '));
    return formatRecord({ title: item.titles?.[0]?.title, authors, source: 'DataCite', year: item.publicationYear, journal: item.publisher, doi: row.id, url: item.url || doiUrl(row.id) });
  }).filter(x => x?.title);
}

async function searchZenodo(q, from, to) {
  const url = new URL('https://zenodo.org/api/records/');
  url.search = new URLSearchParams({ q, type: 'Publication', page: '1', size: String(Math.min(25, MAX_PER_SOURCE)), sort: 'mostrecent' }).toString();
  const data = await getJSON(url);
  return (data.hits?.hits || []).map(row => {
    const item = row.metadata || {}, year = yearOf(item.publication_date || item.imprint?.date);
    if (year && (year < from || year > to)) return null;
    const authors = (item.creators || []).map(a => a.name || '');
    return formatRecord({ title: item.title, authors, source: 'Zenodo', year, journal: item.journal_title || item.journal?.title, doi: item.doi, url: row.links?.html || item.url || doiUrl(item.doi) });
  }).filter(x => x?.title);
}

async function searchPlos(q, from, to) {
  if (!PLOS_API_KEY) throw new Error('PLOS requires an API key. Configure PLOS_API_KEY.');
  const url = new URL('https://api.plos.org/search');
  const query = `(${q}) AND publication_date:[${from}-01-01T00:00:00Z TO ${to}-12-31T23:59:59Z]`;
  url.search = new URLSearchParams({ q: query, fq: 'doc_type:full', fl: 'id,title_display,author_display,publication_date,journal', wt: 'json', rows: String(Math.min(100, MAX_PER_SOURCE)), start: '0', api_key: PLOS_API_KEY }).toString();
  const data = await getJSON(url), docs = data.response?.docs || [];
  return docs.map(item => {
    const journal = item.journal || 'plosone';
    const articleUrl = `https://journals.plos.org/${journal}/article?id=${encodeURIComponent(item.id || '')}`;
    return formatRecord({ title: item.title_display, authors: item.author_display, source: 'PLOS', year: yearOf(item.publication_date), journal, doi: item.id, url: articleUrl });
  }).filter(x => x.title);
}

async function searchPreprintServer(q, from, to, server) {
  const name = server === 'medrxiv' ? 'medRxiv' : 'bioRxiv';
  const url = new URL('https://api.crossref.org/works');
  url.search = new URLSearchParams({ query: q, filter: `from-pub-date:${from}-01-01,until-pub-date:${to}-12-31,type:posted-content,prefix:10.1101`, rows: String(Math.min(100, MAX_PER_SOURCE)), offset: '0', select: 'DOI,title,author,published,container-title,publisher,URL' }).toString();
  const rows = (await getJSON(url)).message?.items || [];
  return rows.filter(item => String(item.URL || '').toLowerCase().includes(server + '.org') || String(item.publisher || '').toLowerCase().includes(server)).map(item => {
    const date = item.published?.['date-parts']?.[0]?.[0];
    return formatRecord({ title: item.title, authors: item.author, source: name, year: date, journal: item['container-title']?.[0] || name, doi: item.DOI, url: item.URL || `https://${server}.org/content/${item.DOI}` });
  }).filter(x => x.title);
}


const safeArticleUrl = value => {
  try { const u = new URL(value); return u.protocol === 'https:' && !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/i.test(u.hostname) && !u.username && !u.password ? u : null; } catch { return null; }
};
async function findPublicEmail(value, doi = '') {
  let current = safeArticleUrl(value);
  if (!current) throw new Error('Only public HTTPS article pages can be checked.');
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Chitragupt/1.0 (article metadata lookup)', Accept: 'text/html,application/xhtml+xml' } });
    if ([301,302,303,307,308].includes(response.status)) { const next = response.headers.get('location'); if (!next) break; current = safeArticleUrl(new URL(next, current).href); if (!current) throw new Error('Article page redirected outside public HTTPS.'); continue; }
    if (!response.ok) throw new Error(`Article page returned ${response.status}.`);
    const type = response.headers.get('content-type') || '';
    if (!type.includes('text/html') && !type.includes('application/xhtml+xml')) throw new Error('The article link did not return an HTML page.');
    const reader = response.body.getReader(); let html = '', size = 0;
    while (size < 1500000) { const { done, value: chunk } = await reader.read(); if (done) break; size += chunk.length; html += new TextDecoder().decode(chunk, { stream: true }); }
    await reader.cancel().catch(()=>{});
    const candidates = new Set();
    for (const m of html.matchAll(/<meta\b[^>]*(?:name|property)=["'](?:citation_author_email|author_email|dc\.creator\.email|og:email)["'][^>]*content=["']([^"']+)["'][^>]*>/gi)) candidates.add(m[1]);
    for (const m of html.matchAll(/<meta\b[^>]*content=["']([^"']+)["'][^>]*(?:name|property)=["'](?:citation_author_email|author_email|dc\.creator\.email|og:email)["'][^>]*>/gi)) candidates.add(m[1]);
    for (const m of html.matchAll(/<a\b[^>]*href=["']mailto:([^"'?"']+)/gi)) candidates.add(m[1]);
    for (const m of html.matchAll(/<email\b[^>]*>([^<]+)<\/email>/gi)) candidates.add(m[1]);
    for (const m of html.matchAll(/(?:aria-label|title|data-email|data-value)=["']([^"']+)["']/gi)) if (/@/.test(m[1])) candidates.add(m[1]);
    for (const m of html.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)) candidates.add(m[0]);
    for (const m of html.matchAll(/data-cfemail=["']([0-9a-f]+)["']/gi)) { const hex=m[1], key=parseInt(hex.slice(0,2),16); let email=''; for(let i=2;i<hex.length;i+=2) email+=String.fromCharCode(parseInt(hex.slice(i,i+2),16)^key); candidates.add(email); }
    const emails = [...candidates].map(x => x.replace(/^mailto:/i,'').trim()).filter(x => /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(x) && !/(sentry|tracking|analytics|telemetry|noreply|no-reply|bounce|mailer-daemon|mailgun|sendgrid|amazonses)/i.test(x.split('@').pop()));
    const focused = emails.find(email => { const i = html.toLowerCase().indexOf(email.toLowerCase()); const area = html.slice(Math.max(0,i-700), i+700); return /correspond|author|email|e-mail/i.test(area); });
    let usable = focused && emails.includes(focused) ? [focused] : emails;
    if (!usable.length && /^10\.\d{4,9}\/\S+$/i.test(doi)) {
      try {
        const lookup = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
        lookup.search = new URLSearchParams({ query: `DOI:${doi}`, format: 'json', pageSize: '1', resultType: 'lite' }).toString();
        const pmcid = (await getJSON(lookup)).resultList?.result?.[0]?.pmcid;
        if (pmcid) {
          const xmlUrl = `https://www.ebi.ac.uk/europepmc/webservices/rest/${encodeURIComponent(pmcid)}/fullTextXML`;
          const xml = await (await withTimeout(xmlUrl, { headers: { Accept: 'application/xml,text/xml' } })).text();
          usable = [...xml.matchAll(/<(?:email|emailAddress)\b[^>]*>([\s\S]*?)<\/(?:email|emailAddress)>/gi)].map(m => m[1].replace(/<[^>]+>/g,'').replace(/&amp;/g,'&').trim()).filter(x => /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(x) && !/(sentry|tracking|analytics|telemetry|noreply|no-reply|bounce|mailer-daemon|mailgun|sendgrid|amazonses)/i.test(x.split('@').pop()));
        }
      } catch {}
    }
    return { email: [...new Set(usable.map(x => x.toLowerCase()))].join('; '), page: current.href };
  }
  throw new Error('Could not open the article page.');
}

function mergeRecords(groups) {
  const merged = new Map();
  for (const records of groups) for (const item of records) {
    const key = item.doi ? `doi:${item.doi.toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '')}` : `title:${item.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
    const prior = merged.get(key);
    if (!prior) { merged.set(key, { ...item, sourceList: [item.source] }); continue; }
    if (!prior.sourceList.includes(item.source)) prior.sourceList.push(item.source);
    if (!prior.email && item.email) prior.email = item.email;
    if ((!prior.authors || !prior.authors.length) && item.authors?.length) prior.authors = item.authors;
    if (!prior.journal && item.journal) prior.journal = item.journal;
    if (!prior.url && item.url) prior.url = item.url;
    if (!prior.year && item.year) prior.year = item.year;
  }
  return [...merged.values()].map(item => ({ ...item, source: item.sourceList.join(' · ') }));
}

async function runSearch(params) {
  const q = params.get('q')?.trim();
  const from = Math.max(1777, Math.min(2026, Number(params.get('from')) || 2000));
  const to = Math.max(1777, Math.min(2026, Number(params.get('to')) || 2026));
  const selected = new Set((params.get('sources') || 'PubMed,Europe PMC,OpenAlex,Crossref,MDPI').split(',').filter(Boolean));
  if (!q) throw new Error('Enter a search keyword.');
  if (from > to) throw new Error('The start year must be before the end year.');
  const tasks = [];
  if (selected.has('PubMed')) tasks.push({ name: 'PubMed', run: () => searchPubMed(q, from, to) });
  if (selected.has('Europe PMC')) tasks.push({ name: 'Europe PMC', run: () => searchEuropePmc(q, from, to) });
  if (selected.has('OpenAlex')) tasks.push({ name: 'OpenAlex', run: () => searchOpenAlex(q, from, to) });
  if (selected.has('Crossref') || selected.has('MDPI')) tasks.push({ name: 'Crossref', run: () => searchCrossref(q, from, to, selected.has('MDPI')) });
  if (selected.has('ScienceDirect')) tasks.push({ name: 'ScienceDirect', run: () => searchScienceDirect(q, from, to) });
  if (selected.has('Semantic Scholar')) tasks.push({ name: 'Semantic Scholar', run: () => searchSemanticScholar(q, from, to) });
  if (selected.has('arXiv')) tasks.push({ name: 'arXiv', run: () => searchArxiv(q, from, to) });
  if (selected.has('OpenAIRE')) tasks.push({ name: 'OpenAIRE', run: () => searchOpenAire(q, from, to) });
  if (selected.has('DOAJ')) tasks.push({ name: 'DOAJ', run: () => searchDoaj(q, from, to) });
  if (selected.has('CORE')) tasks.push({ name: 'CORE', run: () => searchCore(q, from, to) });
  if (selected.has('DataCite')) tasks.push({ name: 'DataCite', run: () => searchDataCite(q, from, to) });
  if (selected.has('Zenodo')) tasks.push({ name: 'Zenodo', run: () => searchZenodo(q, from, to) });
  if (selected.has('PLOS')) tasks.push({ name: 'PLOS', run: () => searchPlos(q, from, to) });
  if (selected.has('bioRxiv')) tasks.push({ name: 'bioRxiv', run: () => searchPreprintServer(q, from, to, 'biorxiv') });
  if (selected.has('medRxiv')) tasks.push({ name: 'medRxiv', run: () => searchPreprintServer(q, from, to, 'medrxiv') });
  const done = await Promise.all(tasks.map(async task => {
    try { const records = await task.run(); return { name: task.name, records, count: records.length }; }
    catch (error) { return { name: task.name, records: [], count: 0, error: `${task.name}: ${error.message}` }; }
  }));
  const groups = [];
  for (const result of done) {
    if (result.name === 'Crossref') {
      if (selected.has('Crossref')) groups.push(result.records.filter(r => r.source === 'Crossref'));
      if (selected.has('MDPI')) groups.push(result.records.filter(r => r.source === 'MDPI'));
    } else groups.push(result.records);
  }
  const records = mergeRecords(groups).sort((a, b) => (b.year || 0) - (a.year || 0));
  const sourceCounts = done.filter(x => x.name !== 'Crossref').map(x => ({ name: x.name, count: x.count }));
  const crossrefResult = done.find(x => x.name === 'Crossref');
  if (crossrefResult) {
    if (selected.has('Crossref')) sourceCounts.push({ name: 'Crossref', count: crossrefResult.records.filter(r => r.source === 'Crossref').length });
    if (selected.has('MDPI')) sourceCounts.push({ name: 'MDPI via Crossref', count: crossrefResult.records.filter(r => r.source === 'MDPI').length });
  }
  const notices = done.filter(x => x.error).map(x => x.error);
  if (selected.has('ScienceDirect') && !ELSEVIER_KEY) notices.push('ScienceDirect was skipped because no Elsevier API key is configured.');
  return { records, total: records.length, sources: sourceCounts, notices };
}

const readJsonBody = request => new Promise((resolve, reject) => {
  let body = '';
  request.on('data', chunk => { body += chunk; if (body.length > 200000) { reject(new Error('Request body is too large.')); request.destroy(); } });
  request.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('Request body must be valid JSON.')); } });
  request.on('error', reject);
});
const emailAddressFormat = value => {
  const email = String(value || '').trim();
  if (email.length > 254 || !/^[^\s@<>(),;:\\"\[\]]+@[^\s@<>(),;:\\"\[\]]+\.[^\s@<>(),;:\\"\[\]]+$/.test(email)) return false;
  const [local, domain] = email.split('@');
  return local.length <= 64 && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..') && domain.split('.').every(part => part.length > 0 && part.length <= 63 && /^[a-z0-9-]+$/i.test(part) && !part.startsWith('-') && !part.endsWith('-'));
};
const lookupMailDomain = async domain => {
  try { const records = await resolveMx(domain); if (records.some(record => record.exchange === '.')) return { status: 'invalid', reason: 'Domain explicitly does not accept email (null MX).' }; if (records.length) return { status: 'valid', reason: 'Mail exchanger (MX) record found.' }; }
  catch (error) { if (!['ENODATA', 'ENOTFOUND', 'ENONAME'].includes(error.code)) return { status: 'unknown', reason: 'Mail records could not be checked (' + (error.code || 'DNS error') + ').' }; }
  for (const lookup of [resolve4, resolve6]) { try { if ((await lookup(domain)).length) return { status: 'valid', reason: 'No MX record, but the domain resolves and may accept implicit email.' }; } catch (error) { if (!['ENODATA', 'ENOTFOUND', 'ENONAME'].includes(error.code)) return { status: 'unknown', reason: 'Mail records could not be checked (' + (error.code || 'DNS error') + ').' }; } }
  return { status: 'invalid', reason: 'No MX or address records found for this domain.' };
};

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url || '/', `http://${HOST}:${PORT}`);
  if (url.pathname === '/api/config') {
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ scienceDirectEnabled: Boolean(ELSEVIER_KEY), openAlexEnabled: Boolean(OPENALEX_API_KEY), coreEnabled: Boolean(CORE_API_KEY), plosEnabled: Boolean(PLOS_API_KEY), unpaywallEnabled: Boolean(UNPAYWALL_EMAIL) }));
    return;
  }
  if (url.pathname === '/api/search') {
    try {
      const result = await runSearch(url.searchParams);
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }
  if (url.pathname === '/api/email' && request.method === 'GET') {
    try {
      const result = await findPublicEmail(url.searchParams.get('url') || '', url.searchParams.get('doi') || '');
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(result));
    } catch (error) { response.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); response.end(JSON.stringify({ error: error.message })); }
    return;
  }
  if (url.pathname === '/api/validate-emails' && request.method === 'POST') {
    try {
      const body = await readJsonBody(request), emails = body.emails;
      if (!Array.isArray(emails) || emails.length > 500) { response.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); response.end(JSON.stringify({ error: 'Send an emails array with at most 500 addresses.' })); return; }
      const uniqueDomains = [...new Set(emails.map(email => String(email || '').trim()).filter(emailAddressFormat).map(email => email.split('@').pop().toLowerCase()))];
      const domainResults = new Map(await Promise.all(uniqueDomains.map(async domain => [domain, await lookupMailDomain(domain)])));
      const results = emails.map(value => { const email = String(value || '').trim(); if (!emailAddressFormat(email)) return { email, status: 'invalid', reason: 'Email format is not valid.' }; return { email, ...domainResults.get(email.split('@').pop().toLowerCase()) }; });
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify({ results }));
    } catch (error) { response.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); response.end(JSON.stringify({ error: error.message || 'Could not check addresses.' })); }
    return;
  }
  if (url.pathname !== '/' && url.pathname !== '/index.html') {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
    return;
  }
  try {
    const html = await readFile(new URL('./index.html', import.meta.url));
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(html);
  } catch (error) {
    response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end(`Could not load the page: ${error.message}`);
  }
});

server.listen(PORT, HOST, () => console.log(`Chitragupt is running at http://${HOST}:${PORT}`));



