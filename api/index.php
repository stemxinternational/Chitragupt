<?php
declare(strict_types=1);

header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: GET, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type');
if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') { http_response_code(204); exit; }
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

function answer(array $data, int $status = 200) {
    http_response_code($status); echo json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE); exit;
}
function request_json(string $url, array $headers = []) {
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
function request_text(string $url) {
    $ch=curl_init($url);curl_setopt_array($ch,[CURLOPT_RETURNTRANSFER=>true,CURLOPT_FOLLOWLOCATION=>true,CURLOPT_MAXREDIRS=>3,CURLOPT_CONNECTTIMEOUT=>12,CURLOPT_TIMEOUT=>25,CURLOPT_HTTPHEADER=>['Accept: application/xml,text/xml','User-Agent: Chitragupt/1.0 (public article metadata lookup)']]);$body=curl_exec($ch);$status=(int)curl_getinfo($ch,CURLINFO_RESPONSE_CODE);$error=curl_error($ch);curl_close($ch);if($body===false)throw new RuntimeException('Could not retrieve open article metadata: '.$error);if($status<200||$status>=300)throw new RuntimeException('Open article metadata returned HTTP '.$status.'.');return (string)$body;
}
function usable_author_email(string $email) {
    if (!filter_var($email, FILTER_VALIDATE_EMAIL)) return false;
    $domain = strtolower(substr(strrchr($email, '@') ?: '', 1));
    foreach (['sentry','tracking','analytics','telemetry','noreply','no-reply','bounce','mailer-daemon','mailgun','sendgrid','amazonses'] as $marker) {
        if (strpos($domain, $marker) !== false) return false;
    }
    return true;
}
function query_url(string $base, array $params) { return $base . '?' . http_build_query($params, '', '&', PHP_QUERY_RFC3986); }
function y_of($value) { if (preg_match('/\b(1[5-9]\d{2}|20\d{2})\b/', (string)$value, $m)) return (int)$m[1]; return null; }
function authors(array $people) {
    $out=[];$seen=[]; foreach ($people as $p) { if (is_string($p)) $n=trim($p); else $n=trim(($p['given']??'').' '.($p['family']??'')) ?: ($p['name']??$p['fullName']??'');$key=strtolower($n); if ($n!==''&&!isset($seen[$key])) {$out[]=$n;$seen[$key]=true;} } return $out;
}
function record($title, array $people, string $source, $year=null, string $journal='', string $doi='', string $url='') {
    if (is_array($title)) $title=$title[0]??''; $title=trim((string)$title);
    return ['title'=>$title, 'authors'=>authors($people), 'email'=>'', 'source'=>$source, 'year'=>(int)$year ?: y_of($year), 'journal'=>$journal, 'doi'=>$doi,
        'url'=>$url ?: ($doi ? 'https://doi.org/'.preg_replace('~^https?://(dx\.)?doi\.org/~i','',$doi) : '')];
}
function pubmed(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS; $s=request_json(query_url('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi',['db'=>'pubmed','term'=>$q,'mindate'=>"$from/01/01",'maxdate'=>"$to/12/31",'datetype'=>'pdat','retstart'=>$offset,'retmax'=>$limit,'retmode'=>'json','sort'=>'relevance']));
    $SOURCE_TOTALS['PubMed']=(int)($s['esearchresult']['count']??0);
    $ids=$s['esearchresult']['idlist']??[]; if (!$ids) return [];
    $d=request_json(query_url('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi',['db'=>'pubmed','id'=>implode(',',$ids),'retmode'=>'json'])); $out=[];
    foreach($ids as $id){$x=$d['result'][$id]??[];$doi='';foreach(($x['articleids']??[]) as $a)if(($a['idtype']??'')==='doi'){$doi=$a['value'];break;}
        $out[]=record($x['title']??'',array_column($x['authors']??[],'name'),'PubMed',$x['pubdate']??'',$x['fulljournalname']??'',$doi,"https://pubmed.ncbi.nlm.nih.gov/$id/");}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function europe_pmc(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS; $d=request_json(query_url('https://www.ebi.ac.uk/europepmc/webservices/rest/search',['query'=>"($q) AND FIRST_PDATE:[$from-01-01 TO $to-12-31]",'format'=>'json','page'=>intdiv($offset,$limit)+1,'pageSize'=>$limit,'resultType'=>'lite']));$SOURCE_TOTALS['Europe PMC']=(int)($d['hitCount']??0);$out=[];
    foreach(($d['resultList']['result']??[]) as $x){$aa=$x['authorList']['author']??[];if(!is_array($aa))$aa=[];$people=array_map(function($a){return isset($a['fullName'])?$a['fullName']:trim((isset($a['firstName'])?$a['firstName']:'').' '.(isset($a['lastName'])?$a['lastName']:''));}, $aa);if(!$people&&!empty($x['authorString']))$people=preg_split('/\s*,\s*/',$x['authorString']);
        $url=!empty($x['pmid'])?'https://europepmc.org/article/MED/'.$x['pmid']:(!empty($x['pmcid'])?'https://europepmc.org/article/PMC/'.$x['pmcid']:'');
        $out[]=record($x['title']??'',$people,'Europe PMC',$x['firstPublicationDate']??$x['pubYear']??'',$x['journalTitle']??'',$x['doi']??'',$url);}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function openalex(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS; $out=[];$chunk=min(100,$limit);for($skip=0;$skip<$limit;$skip+=$chunk){$d=request_json(query_url('https://api.openalex.org/works',['search'=>$q,'filter'=>"from_publication_date:$from-01-01,to_publication_date:$to-12-31",'page'=>intdiv($offset+$skip,$chunk)+1,'per_page'=>$chunk,'select'=>'id,doi,title,publication_year,authorships,primary_location']));$SOURCE_TOTALS['OpenAlex']=(int)($d['meta']['count']??0);foreach(($d['results']??[]) as $x){$people=[];foreach(($x['authorships']??[]) as $a)$people[]=$a['author']['display_name']??'';$loc=$x['primary_location']['landing_page_url']??$x['id']??'';$out[]=record($x['title']??'',$people,'OpenAlex',$x['publication_year']??null,$x['primary_location']['source']['display_name']??'',$x['doi']??'',$x['doi']??$loc);}if(count($d['results']??[])<$chunk)break;}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function crossref(string $q,int $from,int $to,int $offset=0,int $limit=100,bool $mdpiOnly=false) {
    global $SOURCE_TOTALS; $filter="from-pub-date:$from-01-01,until-pub-date:$to-12-31,type:journal-article";if($mdpiOnly)$filter.=',prefix:10.3390';$d=request_json(query_url('https://api.crossref.org/works',['query'=>$q,'filter'=>$filter,'offset'=>$offset,'rows'=>$limit,'select'=>'DOI,title,author,published,published-print,published-online,container-title,publisher,URL,type']));$SOURCE_TOTALS[$mdpiOnly?'MDPI':'Crossref']=(int)($d['message']['total-results']??0);$out=[];
    foreach(($d['message']['items']??[]) as $x){$doi=$x['DOI']??'';$date=$x['published']['date-parts'][0][0]??$x['published-online']['date-parts'][0][0]??$x['published-print']['date-parts'][0][0]??null;
        $r=record($x['title']??'', $x['author']??[], 'Crossref',$date,$x['container-title'][0]??$x['publisher']??'',$doi,$x['URL']??'');$out[]=$r;}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function semanticscholar(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS; $out=[];$heads=[];if(getenv('SEMANTIC_SCHOLAR_API_KEY'))$heads[]='x-api-key: '.getenv('SEMANTIC_SCHOLAR_API_KEY');$chunk=min(100,$limit);for($skip=0;$skip<$limit;$skip+=$chunk){$url=query_url('https://api.semanticscholar.org/graph/v1/paper/search',['query'=>$q,'year'=>"$from-$to",'offset'=>$offset+$skip,'limit'=>$chunk,'fields'=>'title,authors,year,venue,externalIds,url']);$d=request_json($url,$heads);$SOURCE_TOTALS['Semantic Scholar']=(int)($d['total']??0);foreach(($d['data']??[]) as $x){$people=array_column($x['authors']??[],'name');$doi=$x['externalIds']['DOI']??'';$out[]=record($x['title']??'',$people,'Semantic Scholar',$x['year']??null,$x['venue']??'',$doi,$x['url']??'');}if(count($d['data']??[])<$chunk)break;}return $out;
}
function openaire(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS; $d=request_json(query_url('https://api.openaire.eu/graph/v4/research-products',['search'=>$q,'filter'=>"type:publication,fromPublicationYear:$from,toPublicationYear:$to",'page'=>intdiv($offset,$limit)+1,'page_size'=>$limit]));$out=[];
    $SOURCE_TOTALS['OpenAIRE']=(int)($d['header']['total']??$d['total']??count($d['results']??[]));
    foreach(($d['results']??[]) as $x){$ids=array_merge($x['pids']??[],$x['identifiers']??[]);$doi='';foreach($ids as $id)if(strtolower($id['scheme']??$id['type']??'')==='doi'){$doi=$id['value']??'';break;}$people=[];foreach(($x['authors']??$x['contributors']??[]) as $a)$people[]=$a['fullName']??$a['name']??'';$link=$x['instances'][0]['urls'][0]??'';
        $out[]=record($x['mainTitle']??$x['title']['value']??$x['title']??'',$people,'OpenAIRE',$x['publicationDate']??$x['date']??$x['year']??null,$x['journal']['name']??$x['venue']??$x['publisher']??'',$doi,$link);}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function arxiv(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS; $url=query_url('https://export.arxiv.org/api/query',['search_query'=>"all:$q AND submittedDate:[{$from}01010000 TO {$to}12312359]",'start'=>$offset,'max_results'=>$limit,'sortBy'=>'relevance','sortOrder'=>'descending']);
    $ch=curl_init($url);curl_setopt_array($ch,[CURLOPT_RETURNTRANSFER=>true,CURLOPT_FOLLOWLOCATION=>true,CURLOPT_CONNECTTIMEOUT=>12,CURLOPT_TIMEOUT=>65,CURLOPT_HTTPHEADER=>['Accept: application/atom+xml','User-Agent: Chitragupt/1.0 (scholarly metadata search)']]);$xml=curl_exec($ch);$status=(int)curl_getinfo($ch,CURLINFO_RESPONSE_CODE);$err=curl_error($ch);curl_close($ch);if($xml===false)throw new RuntimeException('Could not connect to arXiv: '.$err);if($status<200||$status>=300)throw new RuntimeException('arXiv returned HTTP '.$status.'.');
    if(preg_match('~<opensearch:totalResults>(\d+)</opensearch:totalResults>~',$xml,$tm))$SOURCE_TOTALS['arXiv']=(int)$tm[1];$out=[];preg_match_all('~<entry>(.*?)</entry>~s',$xml,$entries);foreach($entries[1]??[] as $entry){$get=function(string $tag)use($entry){if(preg_match('~<'.$tag.'(?:\s[^>]*)?>(.*?)</'.$tag.'>~s',$entry,$m))return html_entity_decode(strip_tags($m[1]),ENT_QUOTES|ENT_XML1,'UTF-8');return '';};$people=[];preg_match_all('~<author>\s*<name>(.*?)</name>\s*</author>~s',$entry,$am);foreach($am[1]??[] as $n)$people[]=html_entity_decode($n,ENT_QUOTES|ENT_XML1,'UTF-8');$out[]=record(preg_replace('/\s+/',' ',$get('title')),$people,'arXiv',$get('published'),'arXiv preprint','',$get('id'));}return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function public_https_url(string $value) {
    $p=parse_url($value);if(!$p||strtolower($p['scheme']??'')!=='https'||empty($p['host'])||isset($p['user'])||isset($p['pass']))return null;$host=strtolower($p['host']);
    if(filter_var($host,FILTER_VALIDATE_IP)){if(!filter_var($host,FILTER_VALIDATE_IP,FILTER_FLAG_NO_PRIV_RANGE|FILTER_FLAG_NO_RES_RANGE))return null;}
    else{$ips=gethostbynamel($host)?:[];if(!$ips)return null;foreach($ips as $ip)if(!filter_var($ip,FILTER_VALIDATE_IP,FILTER_FLAG_NO_PRIV_RANGE|FILTER_FLAG_NO_RES_RANGE))return null;}
    return $value;
}
function article_email(string $value,string $doi='') {
    $current=public_https_url($value);if(!$current)throw new RuntimeException('Only public HTTPS article pages can be checked.');
    for($i=0;$i<4;$i++){$current=public_https_url($current);if(!$current)throw new RuntimeException('Article page redirected outside public HTTPS.');$location='';$ch=curl_init($current);curl_setopt_array($ch,[CURLOPT_RETURNTRANSFER=>true,CURLOPT_FOLLOWLOCATION=>false,CURLOPT_CONNECTTIMEOUT=>12,CURLOPT_TIMEOUT=>18,CURLOPT_MAXFILESIZE=>1500000,CURLOPT_USERAGENT=>'Chitragupt/1.0 (article metadata lookup)',CURLOPT_HTTPHEADER=>['Accept: text/html,application/xhtml+xml'],CURLOPT_HEADERFUNCTION=>function($curl,$header)use(&$location){if(stripos($header,'Location:')===0)$location=trim(substr($header,9));return strlen($header);}]);$html=curl_exec($ch);$status=(int)curl_getinfo($ch,CURLINFO_RESPONSE_CODE);$type=(string)curl_getinfo($ch,CURLINFO_CONTENT_TYPE);$err=curl_error($ch);curl_close($ch);
        if(in_array($status,[301,302,303,307,308],true)){if(!$location)throw new RuntimeException('Article page redirect had no destination.');if(substr($location,0,2)==='//')$location='https:'.$location;elseif(!preg_match('~^https://~i',$location)){$parts=parse_url($current);$origin='https://'.$parts['host'].(isset($parts['port'])?':'.$parts['port']:'');$location=$origin.(substr($location,0,1)==='/'?$location:rtrim(dirname($parts['path']??'/'),'/').'/'.$location);}$current=$location;continue;}if($html===false)throw new RuntimeException('Could not open article page: '.$err);if($status<200||$status>=300)throw new RuntimeException('Article page returned HTTP '.$status.'.');$contentType=strtolower($type);if(strpos($contentType,'text/html')===false&&strpos($contentType,'application/xhtml+xml')===false)throw new RuntimeException('The article link did not return an HTML page.');
        $source=html_entity_decode($html,ENT_QUOTES|ENT_HTML5,'UTF-8');$candidates=[];
        // Decode Cloudflare's source-hidden email links before scanning the HTML.
        if(preg_match_all('~data-cfemail=["\']([0-9a-f]+)["\']~i',$source,$cfmatches))foreach($cfmatches[1] as $hex){$key=hexdec(substr($hex,0,2));$decoded='';for($j=2;$j<strlen($hex);$j+=2)$decoded.=chr(hexdec(substr($hex,$j,2))^$key);$candidates[]=$decoded;}
        // Publishers often expose contact addresses in mailto links, metadata, icon labels, or plain page source.
        $patterns=['~<meta\b[^>]*(?:name|property)=["\'](?:citation_author_email|author_email|dc\.creator\.email|og:email)["\'][^>]*content=["\']([^"\']+)["\'][^>]*>~i','~<meta\b[^>]*content=["\']([^"\']+)["\'][^>]*(?:name|property)=["\'](?:citation_author_email|author_email|dc\.creator\.email|og:email)["\'][^>]*>~i','~<a\b[^>]*href=["\']mailto:([^"\'?]+)~i','~<email\b[^>]*>([^<]+)</email>~i','~(?:aria-label|title|data-email|data-value)=["\']([^"\'<>]+@[^"\'<>]+)["\']~i','~([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})~i'];foreach($patterns as $pattern){preg_match_all($pattern,$source,$matches);foreach($matches[1]??[] as $email)$candidates[]=$email;}
        $emails=[];foreach($candidates as $candidate){$candidate=trim(preg_replace('/^mailto:/i','',$candidate));$candidate=preg_replace('/\s*(?:\[at\]|\(at\))\s*/i','@',$candidate);$candidate=preg_replace('/\s*(?:\[dot\]|\(dot\))\s*/i','.',$candidate);if(preg_match_all('/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i',$candidate,$found))foreach($found[0] as $email){$at=strrpos($email,'@');$domain=$at===false?'':strtolower(substr($email,$at+1));if(!filter_var($email,FILTER_VALIDATE_EMAIL)||preg_match('~(^|\.)((self-hosted-)?sentry|sentry-next|tracking|analytics|noreply|no-reply)(\.|$)~i',$domain))continue;$emails[strtolower($email)]=$email;}}
        if(!$emails){if(!$doi&&preg_match('~<meta[^>]+name=["\']citation_doi["\'][^>]+content=["\']([^"\']+)["\']~i',$source,$dm))$doi=$dm[1];if($doi&&preg_match('~^10\.\d{4,9}/[^\s<>"\']+$~i',$doi)){try{$found=request_json(query_url('https://www.ebi.ac.uk/europepmc/webservices/rest/search',['query'=>'DOI:'.$doi,'format'=>'json','pageSize'=>1,'resultType'=>'lite']));$pmcid=$found['resultList']['result'][0]['pmcid']??'';if($pmcid){$xml=request_text('https://www.ebi.ac.uk/europepmc/webservices/rest/'.$pmcid.'/fullTextXML');$xml=html_entity_decode($xml,ENT_QUOTES|ENT_XML1,'UTF-8');preg_match_all('~<(?:email|emailAddress)\b[^>]*>(.*?)</(?:email|emailAddress)>~is',$xml,$xm);foreach($xm[1]??[] as $candidate){$candidate=trim(strip_tags($candidate));if(filter_var($candidate,FILTER_VALIDATE_EMAIL)&&!preg_match('~(^|\.)((self-hosted-)?sentry|tracking|analytics|noreply|no-reply)(\.|$)~i',substr(strrchr($candidate,'@')?:'@',1)))$emails[strtolower($candidate)]=$candidate;}}}catch(Throwable $ignored){}}
        $emails=array_filter($emails,'usable_author_email');
        return ['email'=>implode('; ',array_slice(array_values($emails),0,5)),'page'=>$current];}
    }
    throw new RuntimeException('Article page redirected too many times.');
}

$endpoint=$_GET['endpoint']??'';
if($endpoint==='config') answer(['scienceDirectEnabled'=>(bool)getenv('ELSEVIER_API_KEY')]);
if($endpoint==='search'){
    $q=trim((string)($_GET['q']??''));$from=max(1777,min(2026,(int)($_GET['from']??2000)));$to=max(1777,min(2026,(int)($_GET['to']??2026)));
    $selected=array_filter(explode(',',(string)($_GET['sources']??'PubMed,Europe PMC,OpenAlex,Crossref,MDPI')));if($q===''||$from>$to)answer(['error'=>$q===''?'Enter a search keyword.':'The start year must be before the end year.'],400);
    $offsets=json_decode((string)($_GET['offsets']??'{}'),true);if(!is_array($offsets))$offsets=[];$jobs=[];foreach(['PubMed'=>'pubmed','Europe PMC'=>'europe','OpenAlex'=>'openalex','Semantic Scholar'=>'semantic','arXiv'=>'arxiv','OpenAIRE'=>'openaire'] as $name=>$fn)if(in_array($name,$selected,true))$jobs[$name]=$fn;
    if(in_array('Crossref',$selected,true))$jobs['Crossref']='crossref';if(in_array('MDPI',$selected,true))$jobs['MDPI']='mdpi';$SOURCE_TOTALS=[];$groups=[];$counts=[];$notices=[];$starts=[];$nextOffsets=[];$batchLimit=max(1,min(500,(int)($_GET['limit']??500)));$perSourceLimit=min($batchLimit,max(1,intdiv($batchLimit,max(1,count($jobs)))));
    foreach($jobs as $name=>$fn){$starts[$name]=max(0,(int)($offsets[$name]??0));try{switch($fn){case 'pubmed':$items=pubmed($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'europe':$items=europe_pmc($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'openalex':$items=openalex($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'crossref':$items=crossref($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'mdpi':$items=crossref($q,$from,$to,$starts[$name],$perSourceLimit,true);break;case 'semantic':$items=semanticscholar($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'arxiv':$items=arxiv($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'openaire':$items=openaire($q,$from,$to,$starts[$name],$perSourceLimit);break;default:throw new RuntimeException('Unsupported source.');}
        if($name==='MDPI')foreach($items as &$item)$item['source']='MDPI';unset($item);
        $groups[$name]=$items;$counts[]=['name'=>$name==='MDPI'?'MDPI via Crossref':$name,'count'=>count($items)];$nextOffsets[$name]=$starts[$name]+count($items);}
      catch(Throwable $e){$groups[$name]=[];$nextOffsets[$name]=$starts[$name];$notices[]="$name: ".$e->getMessage();$counts[]=['name'=>$name,'count'=>0];}}
    if(in_array('ScienceDirect',$selected,true))$notices[]='ScienceDirect requires an authorized Elsevier API key.';
    $merged=[];foreach($groups as $items)foreach($items as $r){$key=$r['doi']?'doi:'.strtolower(preg_replace('~^https?://(dx\.)?doi\.org/~i','',$r['doi'])):'title:'.strtolower(preg_replace('/[^a-z0-9]+/i',' ',trim($r['title'])));if(!isset($merged[$key])){$r['sourceList']=array_map('trim',explode('·',$r['source']));$merged[$key]=$r;}else{foreach(array_map('trim',explode('·',$r['source'])) as $source)if(!in_array($source,$merged[$key]['sourceList'],true))$merged[$key]['sourceList'][]=$source;foreach(['email','authors','journal','url','year'] as $f)if(empty($merged[$key][$f])&&!empty($r[$f]))$merged[$key][$f]=$r[$f];}}
    $records=array_values(array_map(function($r){$r['source']=implode(' · ',$r['sourceList']);unset($r['sourceList']);return $r;},$merged));usort($records,function($a,$b){return ($b['year']??0)<=>($a['year']??0);});$remaining=0;$hasMore=false;foreach($jobs as $name=>$fn){$total=(int)($SOURCE_TOTALS[$name]??0);$remaining+=max(0,$total-(int)($nextOffsets[$name]??0));if($total>(int)($nextOffsets[$name]??0))$hasMore=true;}
    answer(['records'=>$records,'total'=>count($records),'sources'=>$counts,'notices'=>$notices,'offsets'=>$nextOffsets,'hasMore'=>$hasMore,'remainingEstimate'=>$remaining]);
}
if($endpoint==='email'){try{answer(article_email((string)($_GET['url']??''),(string)($_GET['doi']??'')));}catch(Throwable $e){answer(['error'=>$e->getMessage()],400);}}
answer(['error'=>'Unknown API endpoint.'],404);

