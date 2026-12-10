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

function withPageMeta(records, reportedTotal, rawReceived, nextCursor='') {
  Object.defineProperty(records, 'collectionMeta', {
    value: { reportedTotal: Number.isFinite(Number(reportedTotal)) ? Number(reportedTotal) : null, rawReceived: Number(rawReceived) || 0, nextCursor: nextCursor || '' },
    enumerable: false,
    configurable: true
  });
  return records;
}


async function searchPubMed(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  const search = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi');
  search.search = new URLSearchParams({ db:'pubmed',term:q,mindate:from+'/01/01',maxdate:to+'/12/31',datetype:'pdat',retstart:String(offset),retmax:String(limit),retmode:'json',sort:'relevance' }).toString();
  const result=await getJSON(search),ids=result.esearchresult?.idlist||[],reported=Number(result.esearchresult?.count)||0;
  if(!ids.length)return withPageMeta([],reported,0);
  const summary=new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi');
  summary.search=new URLSearchParams({db:'pubmed',id:ids.join(','),retmode:'json'}).toString();
  const data=await getJSON(summary);
  const records=ids.map(id=>{const item=data.result?.[id]||{};const doi=item.articleids?.find(x=>x.idtype==='doi')?.value||String(item.elocationid||'').match(/doi:\s*(\S+)/i)?.[1]||'';return formatRecord({title:item.title,authors:item.authors?.map(a=>a.name),source:'PubMed',year:yearOf(item.pubdate),journal:item.fulljournalname,doi,url:'https://pubmed.ncbi.nlm.nih.gov/'+id+'/'});}).filter(r=>r.title);
  return withPageMeta(records,reported,ids.length);
}
async function searchEuropePmc(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  const url=new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
  url.search=new URLSearchParams({query:'('+q+') AND FIRST_PDATE:['+from+'-01-01 TO '+to+'-12-31]',format:'json',page:String(Math.floor(offset/limit)+1),pageSize:String(limit),resultType:'lite'}).toString();
  const data=await getJSON(url),rows=data.resultList?.result||[];
  const records=rows.map(item=>{const authors=item.authorList?.author;return formatRecord({title:item.title,authors:Array.isArray(authors)?authors.map(a=>a.fullName||a.lastName):String(item.authorString||'').split(/,\s*/),source:'Europe PMC',year:yearOf(item.firstPublicationDate||item.pubYear),journal:item.journalTitle,doi:item.doi,url:item.pmid?'https://europepmc.org/article/MED/'+item.pmid:item.pmcid?'https://europepmc.org/article/PMC/'+item.pmcid:doiUrl(item.doi)});}).filter(r=>r.title);
  return withPageMeta(records,Number(data.hitCount)||0,rows.length);
}
async function searchOpenAlex(q, from, to, limit=MAX_PER_SOURCE, offset=0, cursor='') {
  const url=new URL('https://api.openalex.org/works');
  const params={search:q,filter:'from_publication_date:'+from+'-01-01,to_publication_date:'+to+'-12-31',per_page:String(Math.min(100,limit)),select:'id,doi,title,publication_year,authorships,primary_location,best_oa_location'};
  if(OPENALEX_API_KEY){params.cursor=cursor||'*';params.sort='publication_date:desc';}else params.page=String(Math.floor(offset/Math.min(100,limit))+1);
  if(CHITRAGUPT_CONTACT_EMAIL)params.mailto=CHITRAGUPT_CONTACT_EMAIL;
  url.search=new URLSearchParams(params).toString();
  const data=await getJSON(url),rows=data.results||[];
  const records=rows.map(item=>formatRecord({title:item.title,authors:item.authorships?.map(a=>a.author?.display_name),source:'OpenAlex',year:item.publication_year,journal:item.primary_location?.source?.display_name,doi:item.doi,url:item.doi||item.best_oa_location?.landing_page_url||item.best_oa_location?.pdf_url||item.primary_location?.landing_page_url||item.id})).filter(r=>r.title);
  return withPageMeta(records,Number(data.meta?.count)||0,rows.length,String(data.meta?.next_cursor||''));
}
async function searchCrossref(q, from, to, includeMdpi=false, limit=MAX_PER_SOURCE, offset=0, cursor='') {
  const url=new URL('https://api.crossref.org/works');
  const params={query:q,filter:'from-pub-date:'+from+'-01-01,until-pub-date:'+to+'-12-31,type:journal-article',rows:String(Math.min(1000,limit)),select:'DOI,title,author,published,published-print,published-online,container-title,publisher,URL,type',cursor:cursor||'*'};
  url.search=new URLSearchParams(params).toString();
  const data=await getJSON(url),message=data.message||{},rows=message.items||[],out=[];
  for(const item of rows){const doi=item.DOI||'',isMdpi=/^10\.3390\//i.test(doi),year=item.published?.['date-parts']?.[0]?.[0]||item['published-online']?.['date-parts']?.[0]?.[0]||item['published-print']?.['date-parts']?.[0]?.[0];out.push(formatRecord({title:item.title,authors:item.author,source:'Crossref',year,journal:item['container-title']?.[0]||item.publisher,doi,url:item.URL||doiUrl(doi)}));if(includeMdpi&&isMdpi)out.push(formatRecord({title:item.title,authors:item.author,source:'MDPI',year,journal:item['container-title']?.[0]||'MDPI',doi,url:item.URL||doiUrl(doi)}));}
  return withPageMeta(out,Number(message['total-results'])||0,rows.length,String(message['next-cursor']||''));
}
async function searchScienceDirect(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  if(!ELSEVIER_KEY)throw new Error('An Elsevier API key is not configured.');
  const url=new URL('https://api.elsevier.com/content/search/scidir');
  const count=Math.min(100,Math.max(10,limit));
  url.search=new URLSearchParams({query:'('+q+') AND PUBYEAR > '+(from-1)+' AND PUBYEAR < '+(to+1),count:String(count),start:String(offset),view:'STANDARD'}).toString();
  const data=await getJSON(url,{headers:{'X-ELS-APIKey':ELSEVIER_KEY,Accept:'application/json'}});
  const search=data['search-results']||{},rows=search.entry||[];
  const records=rows.map(item=>{const link=item.link?.find(x=>x['@ref']==='scidir')?.['@href']||item.link?.[0]?.['@href']||'';const authors=item.authors?.author?(Array.isArray(item.authors.author)?item.authors.author:[item.authors.author]).map(a=>a.$||a['$']):item['dc:creator']?[item['dc:creator']]:[];return formatRecord({title:item['dc:title'],authors,source:'ScienceDirect',year:yearOf(item['prism:coverDate']),journal:item['prism:publicationName'],doi:item['prism:doi'],url:link});}).filter(r=>r.title);
  return withPageMeta(records,Number(search['opensearch:totalResults'])||0,rows.length);
}
async function searchSemanticScholar(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  const url=new URL('https://api.semanticscholar.org/graph/v1/paper/search');
  url.search=new URLSearchParams({query:q,year:from+'-'+to,limit:String(Math.min(1000,limit)),offset:String(offset),fields:'title,authors,year,venue,externalIds,url,publicationDate'}).toString();
  const data=await getJSON(url,{headers:SEMANTIC_SCHOLAR_KEY?{'x-api-key':SEMANTIC_SCHOLAR_KEY}:{}});
  const rows=data.data||[],records=rows.map(item=>formatRecord({title:item.title,authors:item.authors?.map(a=>a.name),source:'Semantic Scholar',year:item.year,journal:item.venue,doi:item.externalIds?.DOI,url:item.url||doiUrl(item.externalIds?.DOI)})).filter(r=>r.title);
  return withPageMeta(records,Number(data.total)||0,rows.length);
}
function decodeXml(value = '') {
  return value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}
async function searchArxiv(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  const url=new URL('https://export.arxiv.org/api/query');
  const query='all:'+q+' AND submittedDate:['+from+'01010000 TO '+to+'12312359]';
  url.search=new URLSearchParams({search_query:query,start:String(offset),max_results:String(limit),sortBy:'relevance',sortOrder:'descending'}).toString();
  const xml=await(await withTimeout(url,{headers:{Accept:'application/atom+xml'}})).text();
  const raw=[...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)];
  const total=Number(xml.match(/<opensearch:totalResults>(\d+)<\/opensearch:totalResults>/)?.[1])||null;
  const records=raw.map(([,entry])=>{const tag=name=>decodeXml(entry.match(new RegExp('<'+name+'[^>]*>([\\\\s\\\\S]*?)</'+name+'>'))?.[1]?.replace(/<[^>]+>/g,'').trim()||'');const authors=[...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>\s*<\/author>/g)].map(([,name])=>decodeXml(name));const link=tag('id');return formatRecord({title:tag('title').replace(/\s+/g,' '),authors,source:'arXiv',year:yearOf(tag('published')),journal:'arXiv preprint',doi:'',url:link});}).filter(r=>r.title);
  return withPageMeta(records,total,raw.length);
}
async function searchOpenAire(q, from, to, limit=MAX_PER_SOURCE, offset=0, cursor='') {
  const url=new URL('https://api.openaire.eu/graph/v4/research-products');
  url.search=new URLSearchParams({search:q,filter:'type:publication,fromPublicationYear:'+from+',toPublicationYear:'+to,page_size:String(Math.min(100,limit)),cursor:cursor||'*'}).toString();
  const data=await getJSON(url),rows=data.results||[],header=data.header||{};
  const records=rows.map(item=>{const ids=[...(item.pids||[]),...(item.identifiers||[])],doi=ids.find(x=>String(x.scheme||x.type||'').toLowerCase()==='doi')?.value||item.doi||'',names=(item.authors||item.contributors||[]).map(a=>a.fullName||a.name||[a.given,a.family].filter(Boolean).join(' ')),link=item.instances?.find(x=>x.urls?.[0])?.urls?.[0]||doiUrl(doi)||item.url||'';return formatRecord({title:item.title?.value||item.title||item.mainTitle||'',authors:names,source:'OpenAIRE',year:yearOf(item.date||item.publicationDate||item.year),journal:item.journal?.name||item.venue||item.publisher,doi,url:link});}).filter(r=>r.title);
  return withPageMeta(records,Number(header.numFound||header.total||data.total)||0,rows.length,String(header.nextCursor||''));
}
async function searchDoaj(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  const query='('+q+') AND bibjson.year:['+from+' TO '+to+']';
  const url='https://doaj.org/api/v4/search/articles/'+encodeURIComponent(query)+'?'+new URLSearchParams({page:String(Math.floor(offset/limit)+1),pageSize:String(Math.min(100,limit))});
  const data=await getJSON(url),rows=data.results||[];
  const records=rows.map(row=>{const item=row.bibjson||row,doi=item.identifier?.find(x=>String(x.type).toLowerCase()==='doi')?.id||'',link=item.link?.find(x=>/fulltext|html/i.test(x.type||''))?.url||'';return formatRecord({title:item.title,authors:item.author?.map(x=>x.name),source:'DOAJ',year:item.year,journal:item.journal?.title,doi,url:link||doiUrl(doi)});}).filter(x=>x.title);
  return withPageMeta(records,Number(data.total??data.count)||0,rows.length);
}
async function searchCore(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  if(!CORE_API_KEY)throw new Error('CORE requires an API key. Configure CORE_API_KEY.');
  const url=new URL('https://api.core.ac.uk/v3/search/outputs');
  url.search=new URLSearchParams({q:q+' AND yearPublished:['+from+' TO '+to+']',limit:String(Math.min(100,limit)),offset:String(offset)}).toString();
  const data=await getJSON(url,{headers:{Authorization:'Bearer '+CORE_API_KEY}}),rows=data.results||[];
  const records=rows.map(item=>{const authors=(item.authors||[]).map(a=>typeof a==='string'?a:a.name||a.fullName||''),doi=item.identifiers?.find(x=>String(x.type).toLowerCase()==='doi')?.identifier||item.doi||'';return formatRecord({title:item.title,authors,source:'CORE',year:item.yearPublished||item.year,journal:item.journals?.[0]?.title||item.publisher,doi,url:item.downloadUrl||item.sourceFulltextUrls?.[0]||doiUrl(doi)});}).filter(x=>x.title);
  return withPageMeta(records,Number(data.totalHits??data.total)||0,rows.length);
}
async function searchDataCite(q, from, to, limit=MAX_PER_SOURCE, offset=0, cursor='') {
  const url=new URL('https://api.datacite.org/dois'),params={query:'('+q+') AND publicationYear:['+from+' TO '+to+']','page[size]':String(Math.min(100,limit))};
  if(cursor)params['page[cursor]']=cursor;else params['page[cursor]']='1';
  url.search=new URLSearchParams(params).toString();
  const data=await getJSON(url),rows=data.data||[];
  const records=rows.map(row=>{const item=row.attributes||{},type=String(item.types?.resourceTypeGeneral||'');if(type&&!/journal.?article|preprint|conference.?paper|text/i.test(type))return null;const authors=(item.creators||[]).map(a=>a.name||[a.givenName,a.familyName].filter(Boolean).join(' '));return formatRecord({title:item.titles?.[0]?.title,authors,source:'DataCite',year:item.publicationYear,journal:item.publisher,doi:row.id,url:item.url||doiUrl(row.id)});}).filter(x=>x?.title);
  const nextUrl=String(data.links?.next||''),nextCursor=nextUrl?new URL(nextUrl).searchParams.get('page[cursor]')||'':'';
  return withPageMeta(records,Number(data.meta?.total)||0,rows.length,nextCursor);
}
async function searchZenodo(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  const url=new URL('https://zenodo.org/api/records/');
  url.search=new URLSearchParams({q,type:'Publication',page:String(Math.floor(offset/25)+1),size:String(Math.min(25,limit)),sort:'mostrecent'}).toString();
  const data=await getJSON(url),rows=data.hits?.hits||[];
  const records=rows.map(row=>{const item=row.metadata||{},year=yearOf(item.publication_date||item.imprint?.date);if(year&&(year<from||year>to))return null;const authors=(item.creators||[]).map(a=>a.name||'');return formatRecord({title:item.title,authors,source:'Zenodo',year,journal:item.journal_title||item.journal?.title,doi:item.doi,url:row.links?.html||item.url||doiUrl(item.doi)});}).filter(x=>x?.title);
  return withPageMeta(records,Number(data.hits?.total?.value??data.hits?.total)||0,rows.length);
}
async function searchPlos(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  if(!PLOS_API_KEY)throw new Error('PLOS requires an API key. Configure PLOS_API_KEY.');
  const url=new URL('https://api.plos.org/search'),query='('+q+') AND publication_date:['+from+'-01-01T00:00:00Z TO '+to+'-12-31T23:59:59Z]';
  url.search=new URLSearchParams({q:query,fq:'doc_type:full',fl:'id,title_display,author_display,publication_date,journal',wt:'json',rows:String(Math.min(100,limit)),start:String(offset),api_key:PLOS_API_KEY}).toString();
  const data=await getJSON(url),response=data.response||{},docs=response.docs||[];
  const records=docs.map(item=>{const journal=item.journal||'plosone',articleUrl='https://journals.plos.org/'+journal+'/article?id='+encodeURIComponent(item.id||'');return formatRecord({title:item.title_display,authors:item.author_display,source:'PLOS',year:yearOf(item.publication_date),journal,doi:item.id,url:articleUrl});}).filter(x=>x.title);
  return withPageMeta(records,Number(response.numFound)||0,docs.length);
}
async function searchEric(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  const quoted=q.replace(/["\\]/g,'\\$&'),search='(title:"'+quoted+'" OR description:"'+quoted+'") AND publicationdateyear:['+from+' TO '+to+']';
  const url=new URL('https://api.ies.ed.gov/eric/');
  url.search=new URLSearchParams({search,format:'json',rows:String(Math.min(100,limit)),start:String(offset)}).toString();
  const data=await getJSON(url),response=data.response||data,rows=response.docs||data.docs||[];
  const records=rows.map(item=>{const authors=Array.isArray(item.author)?item.author:(item.author?[item.author]:[]),id=item.id||item.documentid||'',articleUrl=Array.isArray(item.url)?item.url[0]:item.url;return formatRecord({title:item.title,authors,source:'ERIC',year:item.publicationdateyear||item.publicationDateYear||item.year,journal:item.source||item.publicationtype||'ERIC record',doi:item.doi||'',url:articleUrl||(id?'https://eric.ed.gov/?id='+encodeURIComponent(id):'')});}).filter(record=>record.title&&(!record.year||(record.year>=from&&record.year<=to)));
  return withPageMeta(records,Number(response.numFound||data.numFound)||0,rows.length);
}
async function searchDblp(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  const url=new URL('https://dblp.org/search/publ/api');
  url.search=new URLSearchParams({q,format:'json',h:String(Math.min(1000,limit)),f:String(offset),c:'0'}).toString();
  const data=await getJSON(url),hits=data.result?.hits||{},raw=hits.hit||[],rows=Array.isArray(raw)?raw:(raw.info?[raw]:[]);
  const records=rows.map(hit=>{const info=hit.info||hit;let authors=info.authors?.author||[];if(!Array.isArray(authors))authors=[authors];authors=authors.map(author=>typeof author==='string'?author:author?.text||author?.['#text']||author?.name||'');const doi=typeof info.doi==='string'?info.doi:'';return formatRecord({title:info.title,authors,source:'DBLP',year:yearOf(info.year),journal:info.venue||info.journal||info.booktitle||'',doi,url:info.url||info.ee||(info.key?'https://dblp.org/rec/'+info.key+'.html':'')});}).filter(record=>record.title&&record.year&&record.year>=from&&record.year<=to);
  return withPageMeta(records,Number(hits['@total']||hits.total)||0,rows.length);
}
async function searchInspireHep(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  const url=new URL('https://inspirehep.net/api/literature'),query='('+q+') AND earliest_date:['+from+'-01-01 TO '+to+'-12-31]';
  url.search=new URLSearchParams({q:query,size:String(Math.min(100,limit)),page:String(Math.floor(offset/limit)+1),sort:'mostrecent',fields:'titles,authors.full_name,dois.value,publication_info,earliest_date,preprint_date,arxiv_eprints.value'}).toString();
  const data=await getJSON(url),hits=data.hits||{},rows=hits.hits||[];
  const records=rows.map(hit=>{const metadata=hit.metadata||{},title=metadata.titles?.[0]?.title||metadata.titles?.[0]?.source||'',authors=(metadata.authors||[]).map(author=>author.full_name||author.name||''),doi=metadata.dois?.[0]?.value||'',publication=metadata.publication_info?.[0]||{},arxiv=metadata.arxiv_eprints?.[0]?.value||'',year=yearOf(metadata.earliest_date||metadata.preprint_date||publication.year),articleUrl=doi?doiUrl(doi):(arxiv?'https://arxiv.org/abs/'+arxiv:'https://inspirehep.net/literature/'+hit.id);return formatRecord({title,authors,source:'INSPIRE-HEP',year,journal:publication.journal_title||'INSPIRE literature',doi,url:articleUrl});}).filter(r=>r.title);
  const total=typeof hits.total==='object'?hits.total.value:hits.total;
  return withPageMeta(records,Number(total)||0,rows.length);
}
async function searchOsti(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  const url=new URL('https://www.osti.gov/api/v1/records');
  url.search=new URLSearchParams({q,publication_date_start:'01/01/'+from,publication_date_end:'12/31/'+to,rows:String(Math.min(100,limit)),page:String(Math.floor(offset/Math.min(100,limit))+1),sort:'publication_date',order:'desc'}).toString();
  const data=await getJSON(url),rows=Array.isArray(data)?data:(data.records||data.results||[]);
  const records=rows.map(item=>{let authors=item.authors||item.author||[];if(!Array.isArray(authors))authors=[authors];authors=authors.map(author=>typeof author==='string'?author:author?.name||author?.full_name||'');const id=item.osti_id||item.id||'',doi=item.doi||'',year=yearOf(item.publication_date||item.date||item.year);return formatRecord({title:item.title,authors,source:'OSTI.gov',year,journal:item.journal_name||item.publication_name||item.publisher||'',doi,url:item.url||item.landing_page_url||(id?'https://www.osti.gov/biblio/'+encodeURIComponent(id):doiUrl(doi))});}).filter(r=>r.title&&(!r.year||(r.year>=from&&r.year<=to)));
  return withPageMeta(records,Number(data.total||data.numFound)||null,rows.length);
}
async function searchPubAg(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  if(!PUBAG_API_KEY)throw new Error('PubAg requires a Data.gov API key. Configure PUBAG_API_KEY.');
  const url=new URL('https://pubagapi.nal.usda.gov/rest/search');
  url.search=new URLSearchParams({query:q,_format:'json',page:String(Math.floor(offset/Math.min(100,limit))+1),items_per_page:String(Math.min(100,Math.max(10,limit)))}).toString();
  const data=await getJSON(url,{headers:{'X-Api-Key':PUBAG_API_KEY,Accept:'application/json'}}),rows=data.results||[];
  const records=rows.map(item=>{let authors=item.author||[];if(!Array.isArray(authors))authors=[authors];const doi=item.doi||'',year=yearOf(item.publication_year||item.date);return formatRecord({title:item.title,authors,source:'PubAg',year,journal:item.journal_name||item.publisher||'',doi,url:item.url||item.handle_url||item.pmid_url||doiUrl(doi)});}).filter(r=>r.title&&(!r.year||(r.year>=from&&r.year<=to)));
  return withPageMeta(records,Number(data.pager?.total_results)||0,rows.length);
}
async function searchNasaAds(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  if(!NASA_ADS_API_TOKEN)throw new Error('NASA ADS requires an API token. Configure NASA_ADS_API_TOKEN.');
  const url=new URL('https://api.adsabs.harvard.edu/v1/search/query');
  url.search=new URLSearchParams({q:'('+q+') AND year:['+from+' TO '+to+']',fl:'title,author,pubdate,doi,bibcode,pub',rows:String(Math.min(100,limit)),start:String(offset)}).toString();
  const data=await getJSON(url,{headers:{Authorization:'Bearer '+NASA_ADS_API_TOKEN}}),response=data.response||{},docs=response.docs||[];
  const records=docs.map(item=>{const dois=Array.isArray(item.doi)?item.doi:(item.doi?[item.doi]:[]),bibcode=item.bibcode||'';return formatRecord({title:Array.isArray(item.title)?item.title[0]:item.title,authors:item.author||[],source:'NASA ADS',year:yearOf(item.pubdate),journal:item.pub||'',doi:dois[0]||'',url:bibcode?'https://ui.adsabs.harvard.edu/abs/'+encodeURIComponent(bibcode)+'/abstract':doiUrl(dois[0])});}).filter(r=>r.title);
  return withPageMeta(records,Number(response.numFound)||0,docs.length);
}
async function searchIeeeXplore(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  if(!IEEE_XPLORE_API_KEY)throw new Error('IEEE Xplore requires an API key. Configure IEEE_XPLORE_API_KEY.');
  const url=new URL('https://ieeexploreapi.ieee.org/api/v1/search/articles');
  url.search=new URLSearchParams({apikey:IEEE_XPLORE_API_KEY,format:'json',querytext:q,start_year:String(from),end_year:String(to),max_records:String(Math.min(200,limit)),start_record:String(offset+1)}).toString();
  const data=await getJSON(url),rows=data.articles||[];
  const records=rows.map(item=>{let authors=item.authors?.authors||item.authors||[];if(!Array.isArray(authors))authors=[authors];authors=authors.map(author=>typeof author==='string'?author:author?.full_name||author?.fullName||author?.name||'');const doi=item.doi||'';return formatRecord({title:item.title||item.article_title,authors,source:'IEEE Xplore',year:item.publication_year||item.publicationYear,journal:item.publication_title||item.publicationTitle||'',doi,url:item.html_url||item.pdf_url||doiUrl(doi)});}).filter(r=>r.title);
  return withPageMeta(records,Number(data.total_records)||0,rows.length);
}
async function searchSpringerNature(q, from, to, limit=MAX_PER_SOURCE, offset=0) {
  if(!SPRINGER_NATURE_API_KEY)throw new Error('Springer Nature requires an API key. Configure SPRINGER_NATURE_API_KEY.');
  const url=new URL('https://api.springernature.com/meta/v2/json'),quoted=q.replace(/"/g,'\\"');
  url.search=new URLSearchParams({api_key:SPRINGER_NATURE_API_KEY,q:'keyword:"'+quoted+'" AND date:['+from+'-01-01 TO '+to+'-12-31]',s:String(offset+1),p:String(Math.min(100,limit))}).toString();
  const data=await getJSON(url),rows=data.records||[];
  const records=rows.map(item=>{let authors=item.creator||item.creators||[];if(!Array.isArray(authors))authors=[authors];authors=authors.map(author=>typeof author==='string'?author:author?.creator||author?.name||'');const doi=item.doi||'',urls=item.url||[],articleUrl=Array.isArray(urls)?(urls.find(link=>link.format==='html')?.value||urls[0]?.value||''):urls;return formatRecord({title:item.title,authors,source:'Springer Nature',year:yearOf(item.publicationDate||item.onlineDate||item.printDate),journal:item.journalTitle||item.publicationName||item.bookTitle||'',doi,url:articleUrl||doiUrl(doi)});}).filter(r=>r.title);
  return withPageMeta(records,Number(data.result?.[0]?.total)||0,rows.length);
}
async function searchPreprintServer(q, from, to, server, limit=MAX_PER_SOURCE, offset=0) {
  const name=server==='medrxiv'?'medRxiv':'bioRxiv',url=new URL('https://api.crossref.org/works');
  url.search=new URLSearchParams({query:q,filter:'from-pub-date:'+from+'-01-01,until-pub-date:'+to+'-12-31,type:posted-content,prefix:10.1101',rows:String(Math.min(100,limit)),offset:String(offset),select:'DOI,title,author,published,container-title,publisher,URL'}).toString();
  const data=await getJSON(url),rows=data.message?.items||[];
  const records=rows.filter(item=>String(item.URL||'').toLowerCase().includes(server+'.org')||String(item.publisher||'').toLowerCase().includes(server)).map(item=>{const date=item.published?.['date-parts']?.[0]?.[0];return formatRecord({title:item.title,authors:item.author,source:name,year:date,journal:item['container-title']?.[0]||name,doi:item.DOI,url:item.URL||'https://'+server+'.org/content/'+item.DOI});}).filter(r=>r.title);
  return withPageMeta(records,Number(data.message?.['total-results'])||0,rows.length);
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
  const q=params.get('q')?.trim(),from=Math.max(1777,Math.min(CURRENT_YEAR,Number(params.get('from'))||2000)),to=Math.max(1777,Math.min(CURRENT_YEAR,Number(params.get('to'))||CURRENT_YEAR));
  const selected=new Set((params.get('sources')||'PubMed,Europe PMC,OpenAlex,Crossref,MDPI').split(',').filter(Boolean));
  const requestedLimit=Math.max(1,Math.min(100,Number(params.get('limit'))||100));
  let offsets={},cursors={};try{offsets=JSON.parse(params.get('offsets')||'{}')||{}}catch{}try{cursors=JSON.parse(params.get('cursors')||'{}')||{}}catch{}
  if(!q)throw new Error('Enter a search keyword.');
  if(q.length>300)throw new Error('Search text is too long. Use 300 characters or fewer.');
  if(from>to)throw new Error('The start year must be before the end year.');
  const tasks=[];
  const add=(name,run)=>tasks.push({name,offset:Number(offsets[name]||0),cursor:String(cursors[name]||''),run});
  if(selected.has('PubMed'))add('PubMed',(offset)=>searchPubMed(q,from,to,requestedLimit,offset));
  if(selected.has('Europe PMC'))add('Europe PMC',(offset)=>searchEuropePmc(q,from,to,requestedLimit,offset));
  if(selected.has('OpenAlex'))add('OpenAlex',(offset,cursor)=>searchOpenAlex(q,from,to,requestedLimit,offset,cursor));
  if(selected.has('Crossref'))add('Crossref',(offset,cursor)=>searchCrossref(q,from,to,false,requestedLimit,offset,cursor));
  if(selected.has('MDPI'))add('MDPI',(offset,cursor)=>searchCrossref(q,from,to,true,requestedLimit,offset,cursor));
  if(selected.has('ScienceDirect'))add('ScienceDirect',(offset)=>searchScienceDirect(q,from,to,requestedLimit,offset));
  if(selected.has('Semantic Scholar'))add('Semantic Scholar',(offset)=>searchSemanticScholar(q,from,to,requestedLimit,offset));
  if(selected.has('arXiv'))add('arXiv',(offset)=>searchArxiv(q,from,to,requestedLimit,offset));
  if(selected.has('OpenAIRE'))add('OpenAIRE',(offset,cursor)=>searchOpenAire(q,from,to,requestedLimit,offset,cursor));
  if(selected.has('DOAJ'))add('DOAJ',(offset)=>searchDoaj(q,from,to,requestedLimit,offset));
  if(selected.has('CORE'))add('CORE',(offset)=>searchCore(q,from,to,requestedLimit,offset));
  if(selected.has('DataCite'))add('DataCite',(offset,cursor)=>searchDataCite(q,from,to,requestedLimit,offset,cursor));
  if(selected.has('Zenodo'))add('Zenodo',(offset)=>searchZenodo(q,from,to,requestedLimit,offset));
  if(selected.has('PLOS'))add('PLOS',(offset)=>searchPlos(q,from,to,requestedLimit,offset));
  if(selected.has('ERIC'))add('ERIC',(offset)=>searchEric(q,from,to,requestedLimit,offset));
  if(selected.has('DBLP'))add('DBLP',(offset)=>searchDblp(q,from,to,requestedLimit,offset));
  if(selected.has('INSPIRE-HEP'))add('INSPIRE-HEP',(offset)=>searchInspireHep(q,from,to,requestedLimit,offset));
  if(selected.has('OSTI.gov'))add('OSTI.gov',(offset)=>searchOsti(q,from,to,requestedLimit,offset));
  if(selected.has('PubAg'))add('PubAg',(offset)=>searchPubAg(q,from,to,requestedLimit,offset));
  if(selected.has('NASA ADS'))add('NASA ADS',(offset)=>searchNasaAds(q,from,to,requestedLimit,offset));
  if(selected.has('IEEE Xplore'))add('IEEE Xplore',(offset)=>searchIeeeXplore(q,from,to,requestedLimit,offset));
  if(selected.has('Springer Nature'))add('Springer Nature',(offset)=>searchSpringerNature(q,from,to,requestedLimit,offset));
  if(selected.has('bioRxiv'))add('bioRxiv',(offset)=>searchPreprintServer(q,from,to,'biorxiv',requestedLimit,offset));
  if(selected.has('medRxiv'))add('medRxiv',(offset)=>searchPreprintServer(q,from,to,'medrxiv',requestedLimit,offset));
  const done=await Promise.all(tasks.map(async task=>{
    try{const records=await task.run(task.offset,task.cursor),meta=records.collectionMeta||{};return {name:task.name,offset:task.offset,cursor:task.cursor,records,count:records.length,meta};}
    catch(error){return {name:task.name,offset:task.offset,cursor:task.cursor,records:[],count:0,meta:{rawReceived:0,reportedTotal:null},error:task.name+': '+error.message};}
  }));
  const records=mergeRecords(done.map(x=>x.records)).sort((a,b)=>(b.year||0)-(a.year||0));
  const sources=done.map(x=>({name:x.name,count:x.count}));
  const notices=done.filter(x=>x.error).map(x=>x.error),sourceAudit={},sourceHasMore={},nextOffsets={},nextCursors={};
  let hasMore=false,remainingEstimate=0;
  for(const item of done){
    const rawReceived=Number(item.meta.rawReceived??item.count)||0,reportedTotal=item.meta.reportedTotal===null||item.meta.reportedTotal===undefined?null:Number(item.meta.reportedTotal),nextOffset=item.offset+rawReceived,nextCursor=String(item.meta.nextCursor||'');
    if(nextCursor&&nextCursor!==item.cursor)nextCursors[item.name]=nextCursor;
    let more=Boolean(nextCursors[item.name])||(reportedTotal!==null?reportedTotal>nextOffset:rawReceived>=requestedLimit&&rawReceived>0);
    if(rawReceived===0&&!nextCursors[item.name])more=false;
    if(item.name==='OpenAlex'&&!OPENALEX_API_KEY&&nextOffset>=10000&&reportedTotal!==null&&reportedTotal>10000){more=false;notices.push('OpenAlex reached its 10,000-record keyless paging limit. Configure OPENALEX_API_KEY to continue.');}
    if(item.error)more=true;
    nextOffsets[item.name]=nextOffset;sourceHasMore[item.name]=more;hasMore=hasMore||more;
    if(reportedTotal!==null)remainingEstimate+=Math.max(0,reportedTotal-nextOffset);
    sourceAudit[item.name]={reportedTotal,rawReceived,parsedRecords:item.count,filteredOrMissingTitle:Math.max(0,rawReceived-item.count),nextOffset,hasMore:more,error:item.error||''};
  }
  return {records,total:records.length,sources,notices,offsets:nextOffsets,cursors:nextCursors,sourceAudit,sourceHasMore,hasMore,remainingEstimate};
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



