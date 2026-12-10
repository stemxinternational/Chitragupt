import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { resolve4, resolve6 } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';

const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const MAX_PER_SOURCE = 100;
const CURRENT_YEAR = new Date().getFullYear();
const ELSEVIER_KEY = process.env.ELSEVIER_API_KEY || '';
const SEMANTIC_SCHOLAR_KEY = process.env.SEMANTIC_SCHOLAR_API_KEY || '';
const OPENALEX_API_KEY = process.env.OPENALEX_API_KEY || '';
const CORE_API_KEY = process.env.CORE_API_KEY || '';
const PLOS_API_KEY = process.env.PLOS_API_KEY || '';
const PUBAG_API_KEY = process.env.PUBAG_API_KEY || '';
const NASA_ADS_API_TOKEN = process.env.NASA_ADS_API_TOKEN || '';
const IEEE_XPLORE_API_KEY = process.env.IEEE_XPLORE_API_KEY || '';
const SPRINGER_NATURE_API_KEY = process.env.SPRINGER_NATURE_API_KEY || '';
const UNPAYWALL_EMAIL = process.env.UNPAYWALL_EMAIL || '';
const CHITRAGUPT_CONTACT_EMAIL = process.env.CHITRAGUPT_CONTACT_EMAIL || '';
const providerNextAt = new Map();
const apiRateBuckets = new Map();
function enforceApiRate(request, bucket, limit, windowMs) {
  const now=Date.now(),key=`${bucket}:${request.socket.remoteAddress||'unknown'}`;let state=apiRateBuckets.get(key);
  if(!state||now-state.started>=windowMs)state={started:now,count:0};
  if(state.count>=limit){const error=new Error('Too many requests. Wait briefly, then try again.');error.status=429;error.retryAfter=Math.max(1,Math.ceil((state.started+windowMs-now)/1000));throw error;}
  state.count++;apiRateBuckets.set(key,state);
  if(apiRateBuckets.size>10000)for(const [oldKey,value] of apiRateBuckets)if(now-value.started>windowMs*2)apiRateBuckets.delete(oldKey);
}
const waitForProvider = async host => {
  const interval = /arxiv\.org$/i.test(host) ? 3100 : /ncbi\.nlm\.nih\.gov$/i.test(host) ? 340 : /crossref\.org$/i.test(host) ? (CHITRAGUPT_CONTACT_EMAIL ? 340 : 1050) : 150;
  const now = Date.now(), slot = Math.max(now, providerNextAt.get(host) || 0);
  providerNextAt.set(host, slot + interval);
  if (slot > now) await new Promise(resolve => setTimeout(resolve, slot - now));
};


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
  const requestUrl = new URL(url);
  const host = requestUrl.hostname;
  if (/^api\\.crossref\\.org$/i.test(host) && CHITRAGUPT_CONTACT_EMAIL && !requestUrl.searchParams.has('mailto')) requestUrl.searchParams.set('mailto', CHITRAGUPT_CONTACT_EMAIL);
  if (/ncbi\\.nlm\\.nih\\.gov$/i.test(host)) { if (!requestUrl.searchParams.has('tool')) requestUrl.searchParams.set('tool', 'Chitragupt'); if (CHITRAGUPT_CONTACT_EMAIL && !requestUrl.searchParams.has('email')) requestUrl.searchParams.set('email', CHITRAGUPT_CONTACT_EMAIL); }
  await waitForProvider(host);
  const timeoutMs = host === 'www.ebi.ac.uk' ? 60000 : 35000;
  let response;
  try {
    response = await fetch(requestUrl.href, { ...options, signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'Chitragupt/1.0 (local scholarly metadata search)', ...(options.headers || {}) } });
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
const jsonResponseCache=new Map();
const getJSON=async(url,options)=>{
  const key=String(url)+(options?.headers?.Authorization?'|auth:'+options.headers.Authorization.slice(0,20):'');const now=Date.now(),cached=jsonResponseCache.get(key);
  if(cached&&cached.expires>now)return structuredClone(cached.value);
  if(cached)jsonResponseCache.delete(key);
  const value=await (await withTimeout(url,options)).json();jsonResponseCache.set(key,{expires:now+600000,value});
  if(jsonResponseCache.size>1000)for(const [cacheKey,item] of jsonResponseCache)if(item.expires<=now)jsonResponseCache.delete(cacheKey);
  return structuredClone(value);
};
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
  const url = new URL('https://api.openalex.org/works');
  const params = { search: q, filter: 'from_publication_date:' + from + '-01-01,to_publication_date:' + to + '-12-31', per_page: String(MAX_PER_SOURCE), select: 'id,doi,title,publication_year,authorships,primary_location,best_oa_location' };
  if (OPENALEX_API_KEY) params.api_key = OPENALEX_API_KEY;
  if (CHITRAGUPT_CONTACT_EMAIL) params.mailto = CHITRAGUPT_CONTACT_EMAIL;
  url.search = new URLSearchParams(params).toString();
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



async function searchEric(q, from, to) {
  const quoted = q.replace(/["\\]/g, '\\const quoted = q.replace(/["\\]/g, '\\async function searchPreprintServer(q, from, to, server) {');');
  const search = '(title:"' + quoted + '" OR description:"' + quoted + '") AND publicationdateyear:[' + from + ' TO ' + to + ']';
  const url = new URL('https://api.ies.ed.gov/eric/');
  url.search = new URLSearchParams({ search, format: 'json', rows: String(MAX_PER_SOURCE), start: '0' }).toString();
  const data = await getJSON(url);
  const response = data.response || data;
  const docs = response.docs || data.docs || [];
  return docs.map(item => {
    const authors = Array.isArray(item.author) ? item.author : (item.author ? [item.author] : []);
    const id = item.id || item.documentid || '';
    const articleUrl = Array.isArray(item.url) ? item.url[0] : item.url;
    return formatRecord({ title: item.title, authors, source: 'ERIC', year: item.publicationdateyear || item.publicationDateYear || item.year, journal: item.source || item.publicationtype || 'ERIC record', doi: item.doi || '', url: articleUrl || (id ? 'https://eric.ed.gov/?id=' + encodeURIComponent(id) : '') });
  }).filter(record => record.title && (!record.year || (record.year >= from && record.year <= to)));
}

async function searchDblp(q, from, to) {
  const url = new URL('https://dblp.org/search/publ/api');
  url.search = new URLSearchParams({ q, format: 'json', h: String(Math.min(1000, Math.max(MAX_PER_SOURCE, 100))), f: '0', c: '0' }).toString();
  const data = await getJSON(url);
  const hits = data.result?.hits || {};
  const rows = hits.hit || [];
  const items = Array.isArray(rows) ? rows : [rows];
  return items.map(hit => {
    const info = hit.info || hit;
    let authors = info.authors?.author || [];
    if (!Array.isArray(authors)) authors = [authors];
    authors = authors.map(author => typeof author === 'string' ? author : author?.text || author?.['#text'] || author?.name || '');
    const doi = typeof info.doi === 'string' ? info.doi : '';
    return formatRecord({ title: info.title, authors, source: 'DBLP', year: yearOf(info.year), journal: info.venue || info.journal || info.booktitle || '', doi, url: info.url || info.ee || (info.key ? 'https://dblp.org/rec/' + info.key + '.html' : '') });
  }).filter(record => record.title && record.year && record.year >= from && record.year <= to);
}

async function searchInspireHep(q, from, to) {
  const url = new URL('https://inspirehep.net/api/literature');
  const query = '(' + q + ') AND earliest_date:[' + from + '-01-01 TO ' + to + '-12-31]';
  url.search = new URLSearchParams({ q: query, size: String(Math.min(100, MAX_PER_SOURCE)), page: '1', sort: 'mostrecent', fields: 'titles,authors.full_name,dois.value,publication_info,earliest_date,preprint_date,arxiv_eprints.value' }).toString();
  const data = await getJSON(url);
  const hits = data.hits || {};
  return (hits.hits || []).map(hit => {
    const metadata = hit.metadata || {};
    const title = metadata.titles?.[0]?.title || metadata.titles?.[0]?.source || '';
    const authors = (metadata.authors || []).map(author => author.full_name || author.name || '');
    const doi = metadata.dois?.[0]?.value || '';
    const publication = metadata.publication_info?.[0] || {};
    const arxiv = metadata.arxiv_eprints?.[0]?.value || '';
    const year = yearOf(metadata.earliest_date || metadata.preprint_date || publication.year);
    const articleUrl = doi ? doiUrl(doi) : (arxiv ? 'https://arxiv.org/abs/' + arxiv : 'https://inspirehep.net/literature/' + hit.id);
    return formatRecord({ title, authors, source: 'INSPIRE-HEP', year, journal: publication.journal_title || 'INSPIRE literature', doi, url: articleUrl });
  }).filter(record => record.title);
}

async function searchOsti(q, from, to) {
  const url = new URL('https://www.osti.gov/api/v1/records');
  url.search = new URLSearchParams({ q, publication_date_start: '01/01/' + from, publication_date_end: '12/31/' + to, rows: String(Math.min(100, MAX_PER_SOURCE)), page: '1', sort: 'publication_date', order: 'desc' }).toString();
  const data = await getJSON(url);
  const rows = Array.isArray(data) ? data : (data.records || data.results || []);
  return rows.map(item => {
    let authors = item.authors || item.author || [];
    if (!Array.isArray(authors)) authors = [authors];
    authors = authors.map(author => typeof author === 'string' ? author : author?.name || author?.full_name || '');
    const id = item.osti_id || item.id || '';
    const doi = item.doi || '';
    const year = yearOf(item.publication_date || item.date || item.year);
    return formatRecord({ title: item.title, authors, source: 'OSTI.gov', year, journal: item.journal_name || item.publication_name || item.publisher || '', doi, url: item.url || item.landing_page_url || (id ? 'https://www.osti.gov/biblio/' + encodeURIComponent(id) : doiUrl(doi)) });
  }).filter(record => record.title && (!record.year || (record.year >= from && record.year <= to)));
}

async function searchPubAg(q, from, to) {
  if (!PUBAG_API_KEY) throw new Error('PubAg requires a Data.gov API key. Configure PUBAG_API_KEY.');
  const url = new URL('https://pubagapi.nal.usda.gov/rest/search');
  url.search = new URLSearchParams({ query: q, _format: 'json', page: '1', items_per_page: String(Math.min(100, Math.max(10, MAX_PER_SOURCE))) }).toString();
  const data = await getJSON(url, { headers: { 'X-Api-Key': PUBAG_API_KEY, Accept: 'application/json' } });
  return (data.results || []).map(item => {
    let authors = item.author || [];
    if (!Array.isArray(authors)) authors = [authors];
    const doi = item.doi || '';
    const year = yearOf(item.publication_year || item.date);
    return formatRecord({ title: item.title, authors, source: 'PubAg', year, journal: item.journal_name || item.publisher || '', doi, url: item.url || item.handle_url || item.pmid_url || doiUrl(doi) });
  }).filter(record => record.title && (!record.year || (record.year >= from && record.year <= to)));
}

async function searchNasaAds(q, from, to) {
  if (!NASA_ADS_API_TOKEN) throw new Error('NASA ADS requires an API token. Configure NASA_ADS_API_TOKEN.');
  const url = new URL('https://api.adsabs.harvard.edu/v1/search/query');
  url.search = new URLSearchParams({ q: '(' + q + ') AND year:[' + from + ' TO ' + to + ']', fl: 'title,author,pubdate,doi,bibcode,pub', rows: String(Math.min(100, MAX_PER_SOURCE)), start: '0' }).toString();
  const data = await getJSON(url, { headers: { Authorization: 'Bearer ' + NASA_ADS_API_TOKEN } });
  const response = data.response || {};
  return (response.docs || []).map(item => {
    const dois = Array.isArray(item.doi) ? item.doi : (item.doi ? [item.doi] : []);
    const bibcode = item.bibcode || '';
    return formatRecord({ title: Array.isArray(item.title) ? item.title[0] : item.title, authors: item.author || [], source: 'NASA ADS', year: yearOf(item.pubdate), journal: item.pub || '', doi: dois[0] || '', url: bibcode ? 'https://ui.adsabs.harvard.edu/abs/' + encodeURIComponent(bibcode) + '/abstract' : doiUrl(dois[0]) });
  }).filter(record => record.title);
}

async function searchIeeeXplore(q, from, to) {
  if (!IEEE_XPLORE_API_KEY) throw new Error('IEEE Xplore requires an API key. Configure IEEE_XPLORE_API_KEY.');
  const url = new URL('https://ieeexploreapi.ieee.org/api/v1/search/articles');
  url.search = new URLSearchParams({ apikey: IEEE_XPLORE_API_KEY, format: 'json', querytext: q, start_year: String(from), end_year: String(to), max_records: String(Math.min(200, MAX_PER_SOURCE)), start_record: '1' }).toString();
  const data = await getJSON(url);
  return (data.articles || []).map(item => {
    let authors = item.authors?.authors || item.authors || [];
    if (!Array.isArray(authors)) authors = [authors];
    authors = authors.map(author => typeof author === 'string' ? author : author?.full_name || author?.fullName || author?.name || '');
    const doi = item.doi || '';
    return formatRecord({ title: item.title || item.article_title, authors, source: 'IEEE Xplore', year: item.publication_year || item.publicationYear, journal: item.publication_title || item.publicationTitle || '', doi, url: item.html_url || item.pdf_url || doiUrl(doi) });
  }).filter(record => record.title);
}

async function searchSpringerNature(q, from, to) {
  if (!SPRINGER_NATURE_API_KEY) throw new Error('Springer Nature requires an API key. Configure SPRINGER_NATURE_API_KEY.');
  const url = new URL('https://api.springernature.com/meta/v2/json');
  const quoted = q.replace(/"/g, '\\"');
  url.search = new URLSearchParams({ api_key: SPRINGER_NATURE_API_KEY, q: 'keyword:"' + quoted + '" AND date:[' + from + '-01-01 TO ' + to + '-12-31]', s: '1', p: String(Math.min(100, MAX_PER_SOURCE)) }).toString();
  const data = await getJSON(url);
  return (data.records || []).map(item => {
    let authors = item.creator || item.creators || [];
    if (!Array.isArray(authors)) authors = [authors];
    authors = authors.map(author => typeof author === 'string' ? author : author?.creator || author?.name || '');
    const doi = item.doi || '';
    const urls = item.url || [];
    const articleUrl = Array.isArray(urls) ? (urls.find(link => link.format === 'html')?.value || urls[0]?.value || '') : urls;
    return formatRecord({ title: item.title, authors, source: 'Springer Nature', year: yearOf(item.publicationDate || item.onlineDate || item.printDate), journal: item.journalTitle || item.publicationName || item.bookTitle || '', doi, url: articleUrl || doiUrl(doi) });
  }).filter(record => record.title);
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


function isPublicAddress(value) {
  const address=value.toLowerCase(),family=isIP(address);
  if(family===4){
    const [a,b,c]=address.split('.').map(Number);
    if(a===0||a===10||a===127||a>=224||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&(b===168||b===0&&c===0||b===0&&c===2)||a===100&&b>=64&&b<=127||a===198&&(b===18||b===19||b===51&&c===100)||a===203&&b===0&&c===113)return false;
    return true;
  }
  if(family===6){
    if(address==='::'||address==='::1'||/^f[cd]/.test(address)||/^fe[89ab]/.test(address)||/^ff/.test(address)||address.startsWith('2001:db8:'))return false;
    if(address.startsWith('::ffff:')){const tail=address.slice(7);return isIP(tail)===4&&isPublicAddress(tail);}
    return true;
  }
  return false;
}
async function publicAddress(hostname) {
  const host=hostname.replace(/^\\[|\\]$/g,'');
  if(isIP(host)) { if(!isPublicAddress(host))throw new Error('Only public article hosts can be checked.');return host; }
  const answers=await Promise.allSettled([resolve4(host),resolve6(host)]);
  const addresses=answers.filter(x=>x.status==='fulfilled').flatMap(x=>x.value);
  if(!addresses.length||addresses.some(address=>!isPublicAddress(address)))throw new Error('The article host did not resolve only to public addresses.');
  return addresses[0];
}
async function safeArticleUrl(value) {
  try { const url=new URL(value);if(url.protocol!=='https:'||url.username||url.password||(url.port&&url.port!=='443'))return null;const address=await publicAddress(url.hostname);return {url,address}; } catch { return null; }
}
function fetchPinnedArticle(url,address) {
  return new Promise((resolve,reject)=>{
    const request=https.request(url,{method:'GET',headers:{'User-Agent':'Chitragupt/1.0 (article metadata lookup)','Accept':'text/html,application/xhtml+xml'},lookup:(hostname,options,callback)=>callback(null,address,isIP(address))},response=>{
      const status=response.statusCode||0;resolve({ok:status>=200&&status<300,status,headers:new Headers(response.headers),body:Readable.toWeb(response)});
    });
    request.setTimeout(12000,()=>request.destroy(new Error('Article page request timed out.')));
    request.once('error',reject);request.end();
  });
}
function explicitAuthorEmailPairs(source, articleAuthors = [], articleUrl = '') {
  const pairs=[], names=[], emails=[];
  const attr=(tag,key)=>{const d=tag.match(new RegExp(key+'="([^"]*)"','i')),s=tag.match(new RegExp(key+"='([^']*)'",'i'));return d?.[1]??s?.[1]??''};
  for(const tag of source.match(/<meta\b[^>]*>/gi)||[]){const key=(attr(tag,'name')||attr(tag,'property')).trim().toLowerCase(),value=attr(tag,'content').trim();if(!value)continue;if(['citation_author','dc.creator','dc.creator.name'].includes(key))names.push(value);if(['citation_author_email','author_email','dc.creator.email'].includes(key))emails.push(...[...value.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map(m=>m[0].toLowerCase()))}
  if(names.length&&names.length===emails.length)for(let i=0;i<names.length;i++)if(names[i].trim()&&emails[i])pairs.push({author:names[i].trim(),email:emails[i]});
  const collect=node=>{if(Array.isArray(node)){for(const child of node)collect(child);return}if(!node||typeof node!=='object')return;const name=typeof node.name==='string'?node.name.trim():'',value=node.email,found=typeof value==='string'?[...value.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map(x=>x[0].toLowerCase()):Array.isArray(value)?value.flatMap(x=>typeof x==='string'?[...x.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map(y=>y[0].toLowerCase()):[]):[];if(name&&new Set(found).size===1)pairs.push({author:name,email:found[0]});for(const child of Object.values(node))if(child&&typeof child==='object')collect(child)};
  for(const script of source.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)){try{collect(JSON.parse(decodeXml(script[1])))}catch{}}
  for(const block of source.matchAll(/<contrib\b[^>]*>([\s\S]*?)<\/contrib>/gi)){const values=[...block[1].matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map(m=>m[0].toLowerCase());if(values.length!==1)continue;const nameBlock=block[1].match(/<(?:string-name|name)\b[^>]*>([\s\S]*?)<\/(?:string-name|name)>/i),scope=nameBlock?.[1]||block[1],given=scope.match(/<given-names\b[^>]*>([\s\S]*?)<\/given-names>/i),family=scope.match(/<surname\b[^>]*>([\s\S]*?)<\/surname>/i);const author=given&&family?decodeXml((given[1]+' '+family[1]).replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim()):nameBlock?decodeXml(nameBlock[1].replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim()):'';if(author)pairs.push({author,email:values[0]})}
  const sourceWithMailto=source.replace(/href=["']mailto:([^"']+)["']/gi,'$1'),plain=decodeXml(sourceWithMailto.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]+>/g,' ')).replace(/\s+/g,' '),normalized=plain.toLowerCase();
  const authors=Array.isArray(articleAuthors)?articleAuthors.map(x=>String(x||'').trim()).filter(Boolean):[],positions=authors.map(author=>{const needle=author.replace(/\s+/g,' ').toLowerCase(),start=normalized.indexOf(needle);return start>=0?{author,start,end:start+needle.length}:null}),matched=positions.filter(Boolean);
  const ordered=matched.length>0&&matched.every((item,index)=>index===0||item.start>matched[index-1].start);
  if(ordered)for(let index=0;index<matched.length;index++){const item=matched[index],end=matched[index+1]?.start??Math.min(plain.length,item.end+1200),found=[...plain.slice(item.end,end).matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map(m=>m[0].toLowerCase()),distinct=[...new Set(found)];if(distinct.length===1)pairs.push({author:item.author,email:distinct[0]})}
  const location=articleUrl?new URL(articleUrl):null;
  if(location&&/^(?:www\.)?arxiv\.org$/i.test(location.hostname)&&/^\/html\//i.test(location.pathname)&&authors.length>0){const last=matched[matched.length-1],abstractPos=normalized.indexOf('introduction',last.end);if(abstractPos>=0){const header=plain.slice(0,abstractPos),headerEmails=[...new Set([...header.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map(m=>m[0].toLowerCase()).filter(email=>!/(sentry|tracking|analytics|telemetry|noreply|no-reply|bounce|mailer-daemon|mailgun|sendgrid|amazonses)/i.test(email.split('@').pop())))],firstEmailPos=headerEmails.length?normalized.indexOf(headerEmails[0]): -1;if(headerEmails.length===authors.length)for(let index=0;index<authors.length;index++)pairs.push({author:authors[index],email:headerEmails[index]})}}
  const unique=new Map();for(const pair of pairs)unique.set(pair.email,pair);return [...unique.values()];
}
async function findPublicEmail(value, doi = '', articleAuthors = []) {
  let target = await safeArticleUrl(value);
  if (!target) throw new Error('Only public HTTPS article pages can be checked.');
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetchPinnedArticle(target.url,target.address);
    if ([301,302,303,307,308].includes(response.status)) { const next = response.headers.get('location'); if (!next) break; target = await safeArticleUrl(new URL(next, target.url).href); if (!target) throw new Error('Article page redirected outside public HTTPS.'); continue; }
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
    const emails = [...candidates].map(x => x.replace(/^mailto:/i,'').trim()).filter(x => /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(x) && !/(sentry|tracking|analytics|telemetry|noreply|no-reply|bounce|mailer-daemon|mailgun|sendgrid|amazonses)/i.test(x.split('@').pop()) && !/^(?:info|contact|support|admin|webmaster|privacy|press|editor|editorial|publisher|marketing|help|sales|submissions?|journalpermissions|permissions|copyright|rights|office|available|enquiries|subscriptions?|postmaster|mailerdaemon)$/i.test(x.split('@')[0]));
    let usable = emails;
    let contacts = explicitAuthorEmailPairs(html,articleAuthors);
    const arxivHost=/^(?:www\.)?arxiv\.org$/i.test(new URL(target.url).hostname);
    const arxivDoi=String(doi).match(/^10\.48550\/arxiv\.(\d{4}\.\d{4,5})$/i);
    const arxivPath=new URL(target.url).pathname.match(/^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?$/i);
    const arxivId=arxivDoi?.[1]||((arxivHost&&arxivPath)?decodeURIComponent(arxivPath[1]):'');
    if(arxivId&&/^\d{4}\.\d{4,5}(?:v\d+)?$/i.test(arxivId)){
      try{const arxivUrl='https://arxiv.org/html/'+encodeURIComponent(arxivId);const arxivResponse=await withTimeout(arxivUrl,{headers:{Accept:'text/html'}});if(arxivResponse.ok){const arxivHtml=await arxivResponse.text();const arxivEmails=[...arxivHtml.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map(m=>m[0].toLowerCase());usable=[...new Set([...usable,...arxivEmails])];contacts=[...contacts,...explicitAuthorEmailPairs(arxivHtml,articleAuthors,arxivUrl)];}}catch{}
    }
    if (/^10\.\d{4,9}\/\S+$/i.test(doi)) {
      try {
        const lookup = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
        lookup.search = new URLSearchParams({ query: `DOI:${doi}`, format: 'json', pageSize: '1', resultType: 'lite' }).toString();
        const pmcid = (await getJSON(lookup)).resultList?.result?.[0]?.pmcid;
        if (pmcid) {
          const xmlUrl = `https://www.ebi.ac.uk/europepmc/webservices/rest/${encodeURIComponent(pmcid)}/fullTextXML`;
          const xml = await (await withTimeout(xmlUrl, { headers: { Accept: 'application/xml,text/xml' } })).text();
          contacts = [...contacts,...explicitAuthorEmailPairs(xml,articleAuthors)];
          usable = [...new Set([...usable,...[...xml.matchAll(/<(?:email|emailAddress)\b[^>]*>([\s\S]*?)<\/(?:email|emailAddress)>/gi)].map(m => m[1].replace(/<[^>]+>/g,'').replace(/&amp;/g,'&').trim()).filter(x => /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(x) && !/(sentry|tracking|analytics|telemetry|noreply|no-reply|bounce|mailer-daemon|mailgun|sendgrid|amazonses)/i.test(x.split('@').pop()) && !/^(?:info|contact|support|admin|webmaster|privacy|press|editor|editorial|publisher|marketing|help|sales|submissions?|journalpermissions|permissions|copyright|rights|office|available|enquiries|subscriptions?|postmaster|mailerdaemon)$/i.test(x.split('@')[0]))])];
        }
      } catch {}
    }
    const uniqueEmails=[...new Set(usable.map(x=>x.toLowerCase()))],contactMap=new Map(contacts.map(item=>[String(item.email||'').toLowerCase(),item])),orderedContacts=uniqueEmails.flatMap(email=>contactMap.has(email)?[contactMap.get(email)]:[]);
    return { email: uniqueEmails.join('; '), contacts: orderedContacts, page: target.url.href };
  }
  throw new Error('Could not open the article page.');
}

function mergeRecords(groups) {
  const merged = new Map();
  for (const records of groups) for (const item of records) {
    const key = item.doi ? `doi:${item.doi.toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '')}` : `title:${item.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}|year:${item.year || ''}|author:${String(item.authors?.[0] || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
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
  const from = Math.max(1777, Math.min(CURRENT_YEAR, Number(params.get('from')) || 2000));
  const to = Math.max(1777, Math.min(CURRENT_YEAR, Number(params.get('to')) || CURRENT_YEAR));
  const selected = new Set((params.get('sources') || 'PubMed,Europe PMC,OpenAlex,Crossref,MDPI').split(',').filter(Boolean));
  if (!q) throw new Error('Enter a search keyword.');
  if (q.length > 300) throw new Error('Search text is too long. Use 300 characters or fewer.');
  if (from > to) throw new Error('The start year must be before the end year.');
  const tasks = [];
  if (selected.has('PubMed')) tasks.push({ name: 'PubMed', run: () => searchPubMed(q, from, to) });
  if (selected.has('ERIC')) tasks.push({ name: 'ERIC', run: () => searchEric(q, from, to) });
  if (selected.has('DBLP')) tasks.push({ name: 'DBLP', run: () => searchDblp(q, from, to) });
  if (selected.has('INSPIRE-HEP')) tasks.push({ name: 'INSPIRE-HEP', run: () => searchInspireHep(q, from, to) });
  if (selected.has('OSTI.gov')) tasks.push({ name: 'OSTI.gov', run: () => searchOsti(q, from, to) });
  if (selected.has('PubAg')) tasks.push({ name: 'PubAg', run: () => searchPubAg(q, from, to) });
  if (selected.has('NASA ADS')) tasks.push({ name: 'NASA ADS', run: () => searchNasaAds(q, from, to) });
  if (selected.has('IEEE Xplore')) tasks.push({ name: 'IEEE Xplore', run: () => searchIeeeXplore(q, from, to) });
  if (selected.has('Springer Nature')) tasks.push({ name: 'Springer Nature', run: () => searchSpringerNature(q, from, to) });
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

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url || '/', `http://${HOST}:${PORT}`);
  if (url.pathname === '/api/config') {
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ scienceDirectEnabled: Boolean(ELSEVIER_KEY), openAlexEnabled: true, coreEnabled: Boolean(CORE_API_KEY), plosEnabled: Boolean(PLOS_API_KEY), pubAgEnabled: Boolean(PUBAG_API_KEY), nasaAdsEnabled: Boolean(NASA_ADS_API_TOKEN), ieeeXploreEnabled: Boolean(IEEE_XPLORE_API_KEY), springerNatureEnabled: Boolean(SPRINGER_NATURE_API_KEY), unpaywallEnabled: Boolean(UNPAYWALL_EMAIL) }));
    return;
  }
  if (url.pathname === '/api/search') {
    try {
      enforceApiRate(request,'search',90,60000);
      const result = await runSearch(url.searchParams);
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(error.status||400, { 'Content-Type': 'application/json; charset=utf-8', ...(error.retryAfter?{'Retry-After':String(error.retryAfter)}:{}) });
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }
  if (url.pathname === '/api/email' && request.method === 'GET') {
    try {
      enforceApiRate(request,'email',600,300000);
      const articleUrl=url.searchParams.get('url')||'',doi=url.searchParams.get('doi')||'';let authors=[];try{const parsed=JSON.parse(url.searchParams.get('authors')||'[]');if(Array.isArray(parsed))authors=parsed.filter(x=>typeof x==='string').map(x=>x.trim().slice(0,300)).filter(Boolean).slice(0,100)}catch{}
      if(articleUrl.length>4096||doi.length>200)throw new Error('The article address is too long.');
      const result = await findPublicEmail(articleUrl,doi,authors);
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(result));
    } catch (error) { response.writeHead(error.status||400, { 'Content-Type': 'application/json; charset=utf-8', ...(error.retryAfter?{'Retry-After':String(error.retryAfter)}:{}) }); response.end(JSON.stringify({ error: error.message })); }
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



