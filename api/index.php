<?php
declare(strict_types=1);

header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: GET, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type');
if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') { http_response_code(204); exit; }
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

function answer(array $data, int $status = 200): never {
    http_response_code($status); echo json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE); exit;
}
function request_json(string $url, array $headers = []): array {
    $ch = curl_init($url);
    curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_FOLLOWLOCATION => true, CURLOPT_MAXREDIRS => 3,
        CURLOPT_CONNECTTIMEOUT => 12, CURLOPT_TIMEOUT => 65,
        CURLOPT_HTTPHEADER => array_merge(['Accept: application/json', 'User-Agent: Chitragupt/1.0 (scholarly metadata search)'], $headers)]);
    $body = curl_exec($ch); $status = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE); $error = curl_error($ch); curl_close($ch);
    if ($body === false) throw new RuntimeException('Could not connect to source service: ' . $error);
    if ($status === 429) throw new RuntimeException('Source is rate-limiting requests. Wait briefly, then try again.');
    if ($status < 200 || $status >= 300) throw new RuntimeException('Source returned HTTP ' . $status . '.');
    $json = json_decode($body, true);
    if (!is_array($json)) throw new RuntimeException('Source returned an invalid response.');
    return $json;
}
function query_url(string $base, array $params): string { return $base . '?' . http_build_query($params, '', '&', PHP_QUERY_RFC3986); }
function y_of($value): ?int { if (preg_match('/\b(1[5-9]\d{2}|20\d{2})\b/', (string)$value, $m)) return (int)$m[1]; return null; }
function authors(array $people): array {
    $out=[]; foreach ($people as $p) { if (is_string($p)) $n=trim($p); else $n=trim(($p['given']??'').' '.($p['family']??'')) ?: ($p['name']??$p['fullName']??''); if ($n!=='') $out[]=$n; } return $out;
}
function record($title, array $people, string $source, $year=null, string $journal='', string $doi='', string $url=''): array {
    if (is_array($title)) $title=$title[0]??''; $title=trim((string)$title);
    return ['title'=>$title, 'authors'=>authors($people), 'email'=>'', 'source'=>$source, 'year'=>(int)$year ?: y_of($year), 'journal'=>$journal, 'doi'=>$doi,
        'url'=>$url ?: ($doi ? 'https://doi.org/'.preg_replace('~^https?://(dx\.)?doi\.org/~i','',$doi) : '')];
}
function pubmed(string $q,int $from,int $to): array {
    $s=request_json(query_url('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi',['db'=>'pubmed','term'=>$q,'mindate'=>"$from/01/01",'maxdate'=>"$to/12/31",'datetype'=>'pdat','retmax'=>100,'retmode'=>'json','sort'=>'relevance']));
    $ids=$s['esearchresult']['idlist']??[]; if (!$ids) return [];
    $d=request_json(query_url('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi',['db'=>'pubmed','id'=>implode(',',$ids),'retmode'=>'json'])); $out=[];
    foreach($ids as $id){$x=$d['result'][$id]??[];$doi='';foreach(($x['articleids']??[]) as $a)if(($a['idtype']??'')==='doi'){$doi=$a['value'];break;}
        $out[]=record($x['title']??'',array_column($x['authors']??[],'name'),'PubMed',$x['pubdate']??'',$x['fulljournalname']??'',$doi,"https://pubmed.ncbi.nlm.nih.gov/$id/");}
    return array_values(array_filter($out,fn($r)=>$r['title']!==''));
}
function europe_pmc(string $q,int $from,int $to): array {
    $d=request_json(query_url('https://www.ebi.ac.uk/europepmc/webservices/rest/search',['query'=>"($q) AND FIRST_PDATE:[$from-01-01 TO $to-12-31]",'format'=>'json','pageSize'=>100,'resultType'=>'lite']));$out=[];
    foreach(($d['resultList']['result']??[]) as $x){$aa=$x['authorList']['author']??[];if(!is_array($aa))$aa=[];$people=array_map(fn($a)=>$a['fullName']??$a['lastName']??'', $aa);
        $url=!empty($x['pmid'])?'https://europepmc.org/article/MED/'.$x['pmid']:(!empty($x['pmcid'])?'https://europepmc.org/article/PMC/'.$x['pmcid']:'');
        $out[]=record($x['title']??'',$people,'Europe PMC',$x['firstPublicationDate']??$x['pubYear']??'',$x['journalTitle']??'',$x['doi']??'',$url);}
    return array_values(array_filter($out,fn($r)=>$r['title']!==''));
}
function openalex(string $q,int $from,int $to): array {
    $d=request_json(query_url('https://api.openalex.org/works',['search'=>$q,'filter'=>"from_publication_date:$from-01-01,to_publication_date:$to-12-31",'per_page'=>100,'select'=>'id,doi,title,publication_year,authorships,primary_location']));$out=[];
    foreach(($d['results']??[]) as $x){$people=[];foreach(($x['authorships']??[]) as $a)$people[]=$a['author']['display_name']??'';$loc=$x['primary_location']['landing_page_url']??$x['id']??'';
        $out[]=record($x['title']??'',$people,'OpenAlex',$x['publication_year']??null,$x['primary_location']['source']['display_name']??'',$x['doi']??'',$x['doi']??$loc);}
    return array_values(array_filter($out,fn($r)=>$r['title']!==''));
}
function crossref(string $q,int $from,int $to,bool $includeMdpi): array {
    $d=request_json(query_url('https://api.crossref.org/works',['query'=>$q,'filter'=>"from-pub-date:$from-01-01,until-pub-date:$to-12-31,type:journal-article",'rows'=>100,'select'=>'DOI,title,author,published,published-print,published-online,container-title,publisher,URL,type']));$out=[];
    foreach(($d['message']['items']??[]) as $x){$doi=$x['DOI']??'';$date=$x['published']['date-parts'][0][0]??$x['published-online']['date-parts'][0][0]??$x['published-print']['date-parts'][0][0]??null;
        $r=record($x['title']??'', $x['author']??[], 'Crossref',$date,$x['container-title'][0]??$x['publisher']??'',$doi,$x['URL']??'');$out[]=$r;
        if($includeMdpi && preg_match('/^10\.3390\//i',$doi)){$r['source']='MDPI';$out[]=$r;}}
    return array_values(array_filter($out,fn($r)=>$r['title']!==''));
}
function semanticscholar(string $q,int $from,int $to): array {
    $url=query_url('https://api.semanticscholar.org/graph/v1/paper/search',['query'=>$q,'year'=>"$from-$to",'limit'=>100,'fields'=>'title,authors,year,venue,externalIds,url']);$heads=[];if(getenv('SEMANTIC_SCHOLAR_API_KEY'))$heads[]='x-api-key: '.getenv('SEMANTIC_SCHOLAR_API_KEY');
    $d=request_json($url,$heads);$out=[];foreach(($d['data']??[]) as $x){$people=array_column($x['authors']??[],'name');$doi=$x['externalIds']['DOI']??'';$out[]=record($x['title']??'',$people,'Semantic Scholar',$x['year']??null,$x['venue']??'',$doi,$x['url']??'');}return $out;
}
function openaire(string $q,int $from,int $to): array {
    $d=request_json(query_url('https://api.openaire.eu/graph/v4/research-products',['search'=>$q,'filter'=>"type:publication,fromPublicationYear:$from,toPublicationYear:$to",'page'=>1,'page_size'=>100]));$out=[];
    foreach(($d['results']??[]) as $x){$ids=array_merge($x['pids']??[],$x['identifiers']??[]);$doi='';foreach($ids as $id)if(strtolower($id['scheme']??$id['type']??'')==='doi'){$doi=$id['value']??'';break;}$people=[];foreach(($x['authors']??$x['contributors']??[]) as $a)$people[]=$a['fullName']??$a['name']??'';$link=$x['instances'][0]['urls'][0]??'';
        $out[]=record($x['mainTitle']??$x['title']['value']??$x['title']??'',$people,'OpenAIRE',$x['publicationDate']??$x['date']??$x['year']??null,$x['journal']['name']??$x['venue']??$x['publisher']??'',$doi,$link);}
    return array_values(array_filter($out,fn($r)=>$r['title']!==''));
}
function arxiv(string $q,int $from,int $to): array {
    $url=query_url('https://export.arxiv.org/api/query',['search_query'=>"all:$q AND submittedDate:[{$from}01010000 TO {$to}12312359]",'start'=>0,'max_results'=>100,'sortBy'=>'relevance','sortOrder'=>'descending']);
    $ch=curl_init($url);curl_setopt_array($ch,[CURLOPT_RETURNTRANSFER=>true,CURLOPT_FOLLOWLOCATION=>true,CURLOPT_CONNECTTIMEOUT=>12,CURLOPT_TIMEOUT=>65,CURLOPT_HTTPHEADER=>['Accept: application/atom+xml','User-Agent: Chitragupt/1.0 (scholarly metadata search)']]);$xml=curl_exec($ch);$status=(int)curl_getinfo($ch,CURLINFO_RESPONSE_CODE);$err=curl_error($ch);curl_close($ch);if($xml===false)throw new RuntimeException('Could not connect to arXiv: '.$err);if($status<200||$status>=300)throw new RuntimeException('arXiv returned HTTP '.$status.'.');
    $out=[];preg_match_all('~<entry>(.*?)</entry>~s',$xml,$entries);foreach($entries[1]??[] as $entry){$get=function(string $tag)use($entry){if(preg_match('~<'.$tag.'(?:\s[^>]*)?>(.*?)</'.$tag.'>~s',$entry,$m))return html_entity_decode(strip_tags($m[1]),ENT_QUOTES|ENT_XML1,'UTF-8');return '';};$people=[];preg_match_all('~<author>\s*<name>(.*?)</name>\s*</author>~s',$entry,$am);foreach($am[1]??[] as $n)$people[]=html_entity_decode($n,ENT_QUOTES|ENT_XML1,'UTF-8');$out[]=record(preg_replace('/\s+/',' ',$get('title')),$people,'arXiv',$get('published'),'arXiv preprint','',$get('id'));}return array_values(array_filter($out,fn($r)=>$r['title']!==''));
}
function public_https_url(string $value): ?string {
    $p=parse_url($value);if(!$p||strtolower($p['scheme']??'')!=='https'||empty($p['host'])||isset($p['user'])||isset($p['pass']))return null;$host=strtolower($p['host']);
    if(filter_var($host,FILTER_VALIDATE_IP)){if(!filter_var($host,FILTER_VALIDATE_IP,FILTER_FLAG_NO_PRIV_RANGE|FILTER_FLAG_NO_RES_RANGE))return null;}
    else{$ips=gethostbynamel($host)?:[];if(!$ips)return null;foreach($ips as $ip)if(!filter_var($ip,FILTER_VALIDATE_IP,FILTER_FLAG_NO_PRIV_RANGE|FILTER_FLAG_NO_RES_RANGE))return null;}
    return $value;
}
function article_email(string $value): array {
    $current=public_https_url($value);if(!$current)throw new RuntimeException('Only public HTTPS article pages can be checked.');
    for($i=0;$i<4;$i++){$current=public_https_url($current);if(!$current)throw new RuntimeException('Article page redirected outside public HTTPS.');$location='';$ch=curl_init($current);curl_setopt_array($ch,[CURLOPT_RETURNTRANSFER=>true,CURLOPT_FOLLOWLOCATION=>false,CURLOPT_CONNECTTIMEOUT=>12,CURLOPT_TIMEOUT=>18,CURLOPT_MAXFILESIZE=>1500000,CURLOPT_USERAGENT=>'Chitragupt/1.0 (article metadata lookup)',CURLOPT_HTTPHEADER=>['Accept: text/html,application/xhtml+xml'],CURLOPT_HEADERFUNCTION=>function($curl,$header)use(&$location){if(stripos($header,'Location:')===0)$location=trim(substr($header,9));return strlen($header);}]);$html=curl_exec($ch);$status=(int)curl_getinfo($ch,CURLINFO_RESPONSE_CODE);$type=(string)curl_getinfo($ch,CURLINFO_CONTENT_TYPE);$err=curl_error($ch);curl_close($ch);
        if(in_array($status,[301,302,303,307,308],true)){if(!$location)throw new RuntimeException('Article page redirect had no destination.');if(str_starts_with($location,'//'))$location='https:'.$location;elseif(!preg_match('~^https://~i',$location)){$parts=parse_url($current);$origin='https://'.$parts['host'].(isset($parts['port'])?':'.$parts['port']:'');$location=$origin.(str_starts_with($location,'/')?$location:rtrim(dirname($parts['path']??'/'),'/').'/'.$location);}$current=$location;continue;}if($html===false)throw new RuntimeException('Could not open article page: '.$err);if($status<200||$status>=300)throw new RuntimeException('Article page returned HTTP '.$status.'.');if(!str_contains(strtolower($type),'text/html')&&!str_contains(strtolower($type),'application/xhtml+xml'))throw new RuntimeException('The article link did not return an HTML page.');
        $candidates=[];$patterns=['~<meta\b[^>]*(?:name|property)=["\'](?:citation_author_email|author_email|dc\.creator\.email|og:email)["\'][^>]*content=["\']([^"\']+)["\'][^>]*>~i','~<meta\b[^>]*content=["\']([^"\']+)["\'][^>]*(?:name|property)=["\'](?:citation_author_email|author_email|dc\.creator\.email|og:email)["\'][^>]*>~i','~<a\b[^>]*href=["\']mailto:([^"\'?]+)~i','~<email\b[^>]*>([^<]+)</email>~i','~(?:aria-label|title|data-email|data-value)=["\']([^"\']+@[^"\']+)["\']~i','~([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})~i'];foreach($patterns as $pattern){preg_match_all($pattern,$html,$matches);foreach($matches[1]??[] as $email)$candidates[]=$email;}
        foreach(array_unique($candidates) as $email){$email=trim(preg_replace('/^mailto:/i','',$email));if(filter_var($email,FILTER_VALIDATE_EMAIL))return ['email'=>$email,'page'=>$current];}return ['email'=>'','page'=>$current];}
    throw new RuntimeException('Article page redirected too many times.');
}

$endpoint=$_GET['endpoint']??'';
if($endpoint==='config') answer(['scienceDirectEnabled'=>(bool)getenv('ELSEVIER_API_KEY')]);
if($endpoint==='search'){
    $q=trim((string)($_GET['q']??''));$from=max(1777,min(2026,(int)($_GET['from']??2000)));$to=max(1777,min(2026,(int)($_GET['to']??2026)));
    $selected=array_filter(explode(',',(string)($_GET['sources']??'PubMed,Europe PMC,OpenAlex,Crossref,MDPI')));if($q===''||$from>$to)answer(['error'=>$q===''?'Enter a search keyword.':'The start year must be before the end year.'],400);
    $jobs=[];foreach(['PubMed'=>'pubmed','Europe PMC'=>'europe','OpenAlex'=>'openalex','Semantic Scholar'=>'semantic','arXiv'=>'arxiv','OpenAIRE'=>'openaire'] as $name=>$fn)if(in_array($name,$selected,true))$jobs[$name]=$fn;
    if(in_array('Crossref',$selected,true)||in_array('MDPI',$selected,true))$jobs['Crossref']='crossref';$groups=[];$counts=[];$notices=[];
    foreach($jobs as $name=>$fn){try{$items=match($fn){'pubmed'=>pubmed($q,$from,$to),'europe'=>europe_pmc($q,$from,$to),'openalex'=>openalex($q,$from,$to),'crossref'=>crossref($q,$from,$to,in_array('MDPI',$selected,true)),'semantic'=>semanticscholar($q,$from,$to),'arxiv'=>arxiv($q,$from,$to),'openaire'=>openaire($q,$from,$to)};
        if($name==='Crossref'){if(in_array('Crossref',$selected,true))$groups=array_merge($groups,array_values(array_filter($items,fn($r)=>$r['source']==='Crossref')));if(in_array('MDPI',$selected,true))$groups=array_merge($groups,array_values(array_filter($items,fn($r)=>$r['source']==='MDPI')));$counts[]=['name'=>'Crossref','count'=>count(array_filter($items,fn($r)=>$r['source']==='Crossref'))];if(in_array('MDPI',$selected,true))$counts[]=['name'=>'MDPI via Crossref','count'=>count(array_filter($items,fn($r)=>$r['source']==='MDPI'))];}
        else{$groups=array_merge($groups,$items);$counts[]=['name'=>$name,'count'=>count($items)];}}
      catch(Throwable $e){$notices[]="$name: ".$e->getMessage();$counts[]=['name'=>$name,'count'=>0];}}
    if(in_array('ScienceDirect',$selected,true))$notices[]='ScienceDirect requires an authorized Elsevier API key.';
    $merged=[];foreach($groups as $r){$key=$r['doi']?'doi:'.strtolower(preg_replace('~^https?://(dx\.)?doi\.org/~i','',$r['doi'])):'title:'.strtolower(preg_replace('/[^a-z0-9]+/i',' ',trim($r['title'])));if(!isset($merged[$key])){$r['sourceList']=[$r['source']];$merged[$key]=$r;}else{if(!in_array($r['source'],$merged[$key]['sourceList'],true))$merged[$key]['sourceList'][]=$r['source'];foreach(['email','authors','journal','url','year'] as $f)if(empty($merged[$key][$f])&&!empty($r[$f]))$merged[$key][$f]=$r[$f];}}
    $records=array_values(array_map(function($r){$r['source']=implode(' · ',$r['sourceList']);unset($r['sourceList']);return $r;},$merged));usort($records,fn($a,$b)=>($b['year']??0)<=>($a['year']??0));answer(['records'=>$records,'total'=>count($records),'sources'=>$counts,'notices'=>$notices]);
}
if($endpoint==='email'){try{answer(article_email((string)($_GET['url']??'')));}catch(Throwable $e){answer(['error'=>$e->getMessage()],400);}}
answer(['error'=>'Unknown API endpoint.'],404);

