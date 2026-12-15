<?php
declare(strict_types=1);

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

function answer(array $data, int $status = 200) {
    http_response_code($status); echo json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE); exit;
}
function enforce_rate_limit(string $bucket, int $limit, int $window): void {
    $ip=(string)($_SERVER['REMOTE_ADDR']??'unknown');$key=hash('sha256',$bucket.'|'.$ip);$dir=sys_get_temp_dir().DIRECTORY_SEPARATOR.'chitragupt-rate-limit';
    if(!is_dir($dir)&&!@mkdir($dir,0700,true)&&!is_dir($dir))answer(['error'=>'Request limit service is unavailable.'],503);
    $path=$dir.DIRECTORY_SEPARATOR.$key.'.json';$file=@fopen($path,'c+');if(!$file)answer(['error'=>'Request limit service is unavailable.'],503);
    if(!flock($file,LOCK_EX)){fclose($file);answer(['error'=>'Request limit service is unavailable.'],503);}
    $now=time();rewind($file);$stored=json_decode((string)stream_get_contents($file),true);$events=is_array($stored)?array_values(array_filter($stored,static fn($stamp)=>is_numeric($stamp)&&(int)$stamp>$now-$window)):[];$events=array_map('intval',$events);
    if(count($events)>=$limit){$retry=max(1,$events[0]+$window-$now);flock($file,LOCK_UN);fclose($file);header('Retry-After: '.$retry);answer(['error'=>'Too many requests. Wait briefly, then try again.'],429);}
    $events[]=$now;ftruncate($file,0);rewind($file);fwrite($file,json_encode($events));fflush($file);flock($file,LOCK_UN);fclose($file);
    if(mt_rand(1,100)===1){foreach(glob($dir.DIRECTORY_SEPARATOR.'*.json')?:[] as $old)if(is_file($old)&&filemtime($old)<$now-86400)@unlink($old);}
}
function source_request_url(string $url): string {
    $parts=parse_url($url);$host=strtolower((string)($parts['host']??''));$contact=trim((string)getenv('CHITRAGUPT_CONTACT_EMAIL'));
    if(!filter_var($contact,FILTER_VALIDATE_EMAIL))$contact='';
    if($host==='api.crossref.org'&&$contact&&!str_contains($url,'mailto='))$url.=(str_contains($url,'?')?'&':'?').'mailto='.rawurlencode($contact);
    if(str_contains($host,'ncbi.nlm.nih.gov')){$params=[];parse_str((string)($parts['query']??''),$params);$params['tool']=$params['tool']??'Chitragupt';if($contact)$params['email']=$params['email']??$contact;$base=($parts['scheme']??'https').'://'.$host.($parts['path']??'');$url=$base.'?'.http_build_query($params,'','&',PHP_QUERY_RFC3986);}
    return $url;
}
function source_wait(string $url): void {
    $host=strtolower((string)parse_url($url,PHP_URL_HOST));$interval=str_contains($host,'arxiv.org')?3.1:(str_contains($host,'ncbi.nlm.nih.gov')?0.34:($host==='api.crossref.org'?(getenv('CHITRAGUPT_CONTACT_EMAIL')?0.34:1.05):0.15));
    $path=sys_get_temp_dir().DIRECTORY_SEPARATOR.'chitragupt-provider-'.hash('sha256',$host).'.lock';$file=@fopen($path,'c+');if(!$file)return;
    if(flock($file,LOCK_EX)){rewind($file);$last=(float)stream_get_contents($file);$wait=$interval-(microtime(true)-$last);if($wait>0)usleep((int)($wait*1000000));ftruncate($file,0);rewind($file);fwrite($file,(string)microtime(true));fflush($file);flock($file,LOCK_UN);}fclose($file);
}
function source_cache_path(string $url): string {
    $dir=sys_get_temp_dir().DIRECTORY_SEPARATOR.'chitragupt-source-cache';if(!is_dir($dir))@mkdir($dir,0700,true);return $dir.DIRECTORY_SEPARATOR.hash('sha256',$url).'.json';
}
function request_json(string $url, array $headers = []) {
    $url=source_request_url($url);$cache=source_cache_path($url);if(is_file($cache)&&filemtime($cache)>time()-600){$cached=json_decode((string)@file_get_contents($cache),true);if(is_array($cached))return $cached;}if(mt_rand(1,100)===1){foreach(glob(dirname($cache).DIRECTORY_SEPARATOR.'*.json')?:[] as $old)if(is_file($old)&&filemtime($old)<time()-86400)@unlink($old);}source_wait($url);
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
    @file_put_contents($cache,json_encode($json,JSON_UNESCAPED_SLASHES|JSON_UNESCAPED_UNICODE),LOCK_EX);return $json;
}
function request_text(string $url) {
    $url=source_request_url($url);source_wait($url);$ch=curl_init($url);curl_setopt_array($ch,[CURLOPT_RETURNTRANSFER=>true,CURLOPT_FOLLOWLOCATION=>true,CURLOPT_MAXREDIRS=>3,CURLOPT_CONNECTTIMEOUT=>4,CURLOPT_TIMEOUT=>8,CURLOPT_HTTPHEADER=>['Accept: application/xml,text/xml','User-Agent: Chitragupt/1.0 (public article metadata lookup)']]);$body=curl_exec($ch);$status=(int)curl_getinfo($ch,CURLINFO_RESPONSE_CODE);$error=curl_error($ch);curl_close($ch);if($body===false)throw new RuntimeException('Could not retrieve open article metadata: '.$error);if($status<200||$status>=300)throw new RuntimeException('Open article metadata returned HTTP '.$status.'.');return (string)$body;
}
function usable_author_email(string $email) {
    if (!filter_var($email, FILTER_VALIDATE_EMAIL)) return false;
    $email=strtolower(trim($email));$parts=explode('@',$email);$local=$parts[0]??'';$domain=$parts[1]??'';
    foreach (['sentry','tracking','analytics','telemetry','noreply','no-reply','bounce','mailer-daemon','mailgun','sendgrid','amazonses'] as $marker) {
        if (strpos($domain, $marker) !== false) return false;
    }
    if (preg_match('/\\.(?:gif|png|jpe?g|svg|webp|css|js)$/i',$domain)) return false;
    if (in_array($domain,['example.com','example.org','example.net','mysite.com','test.com','yourdomain.com','domain.com','clinicaltrials.gov'],true)) return false;
    if (preg_match('/^(?:info|contact|support|admin|webmaster|privacy|press|editor|editorial|publisher|marketing|help|sales|submissions?|authorcontracts?|journalpermissions|permissions|copyright|rights|office|available|enquiries|subscriptions?|postmaster|mailerdaemon|noreply|no-reply)(?:[._+-].*)?$/i',$local)) return false;
    if (preg_match('/^(?:john\\.doe|jane\\.doe|jo\\.smith|johnsmith|janedoe|test|example|user)\\d*$/i',$local)) return false;
    return true;
}
function country_name_from_code(string $code) {
    $code=strtoupper(trim($code));
    $known=['US'=>'United States','GB'=>'United Kingdom','UK'=>'United Kingdom','CA'=>'Canada','AU'=>'Australia','NZ'=>'New Zealand','IN'=>'India','CN'=>'China','JP'=>'Japan','DE'=>'Germany','FR'=>'France','IT'=>'Italy','ES'=>'Spain','PT'=>'Portugal','NL'=>'Netherlands','BE'=>'Belgium','CH'=>'Switzerland','SE'=>'Sweden','NO'=>'Norway','DK'=>'Denmark','FI'=>'Finland','AT'=>'Austria','PL'=>'Poland','CZ'=>'Czechia','GR'=>'Greece','IE'=>'Ireland','RU'=>'Russia','BR'=>'Brazil','MX'=>'Mexico','ZA'=>'South Africa','KR'=>'South Korea','SG'=>'Singapore','IL'=>'Israel','TR'=>'Türkiye','TW'=>'Taiwan','MY'=>'Malaysia','TH'=>'Thailand','ID'=>'Indonesia','PK'=>'Pakistan','BD'=>'Bangladesh','EG'=>'Egypt','NG'=>'Nigeria','KE'=>'Kenya','SA'=>'Saudi Arabia','IR'=>'Iran','AR'=>'Argentina','CL'=>'Chile','CO'=>'Colombia','UA'=>'Ukraine','RO'=>'Romania','HU'=>'Hungary','HR'=>'Croatia','RS'=>'Serbia','SI'=>'Slovenia','SK'=>'Slovakia','EE'=>'Estonia','LV'=>'Latvia','LT'=>'Lithuania','LU'=>'Luxembourg','IS'=>'Iceland','CY'=>'Cyprus','BG'=>'Bulgaria','VN'=>'Vietnam','PH'=>'Philippines','QA'=>'Qatar','AE'=>'United Arab Emirates','ET'=>'Ethiopia','TZ'=>'Tanzania','GH'=>'Ghana','UG'=>'Uganda','MA'=>'Morocco','DZ'=>'Algeria','TN'=>'Tunisia','PE'=>'Peru','UY'=>'Uruguay','CR'=>'Costa Rica'];
    if(isset($known[$code]))return $known[$code];
    if(class_exists('Locale')){$label=\Locale::getDisplayRegion('und-'.$code,'en');if($label&&$label!==$code)return $label;}
    return $code;
}
function countries_from_codes(array $codes) {
    $out=[];foreach($codes as $code)if(is_string($code)&&preg_match('/^[A-Z]{2}$/i',trim($code))){$name=country_name_from_code($code);$out[$name]=$name;}return array_values($out);
}
function countries_from_affiliations(array $texts) {
    $names=['United States of America'=>'United States','United States'=>'United States','U.S.A.'=>'United States','USA'=>'United States','United Kingdom'=>'United Kingdom','UK'=>'United Kingdom','Great Britain'=>'United Kingdom','South Korea'=>'South Korea','Republic of Korea'=>'South Korea','Korea, Republic of'=>'South Korea','Türkiye'=>'Türkiye','Turkey'=>'Türkiye','Czech Republic'=>'Czechia','Czechia'=>'Czechia','Russian Federation'=>'Russia','Russia'=>'Russia','Iran, Islamic Republic of'=>'Iran','Islamic Republic of Iran'=>'Iran','Viet Nam'=>'Vietnam','Vietnam'=>'Vietnam','Taiwan'=>'Taiwan','Hong Kong'=>'Hong Kong','China'=>'China','India'=>'India','Canada'=>'Canada','Australia'=>'Australia','New Zealand'=>'New Zealand','Germany'=>'Germany','France'=>'France','Italy'=>'Italy','Spain'=>'Spain','Portugal'=>'Portugal','Netherlands'=>'Netherlands','Belgium'=>'Belgium','Switzerland'=>'Switzerland','Sweden'=>'Sweden','Norway'=>'Norway','Denmark'=>'Denmark','Finland'=>'Finland','Austria'=>'Austria','Poland'=>'Poland','Greece'=>'Greece','Ireland'=>'Ireland','Brazil'=>'Brazil','Mexico'=>'Mexico','South Africa'=>'South Africa','Singapore'=>'Singapore','Israel'=>'Israel','Malaysia'=>'Malaysia','Thailand'=>'Thailand','Indonesia'=>'Indonesia','Pakistan'=>'Pakistan','Bangladesh'=>'Bangladesh','Egypt'=>'Egypt','Nigeria'=>'Nigeria','Kenya'=>'Kenya','Saudi Arabia'=>'Saudi Arabia','Argentina'=>'Argentina','Chile'=>'Chile','Colombia'=>'Colombia','Ukraine'=>'Ukraine','Romania'=>'Romania','Hungary'=>'Hungary','Croatia'=>'Croatia','Serbia'=>'Serbia','Slovenia'=>'Slovenia','Slovakia'=>'Slovakia','Estonia'=>'Estonia','Latvia'=>'Latvia','Lithuania'=>'Lithuania','Luxembourg'=>'Luxembourg','Iceland'=>'Iceland','Cyprus'=>'Cyprus','Bulgaria'=>'Bulgaria','Philippines'=>'Philippines','United Arab Emirates'=>'United Arab Emirates','Morocco'=>'Morocco','Algeria'=>'Algeria','Tunisia'=>'Tunisia','Peru'=>'Peru','Uruguay'=>'Uruguay','Costa Rica'=>'Costa Rica'];
    $out=[];foreach($texts as $text){if(!is_string($text)||$text==='')continue;foreach($names as $term=>$name)if(preg_match('/(?<![\pL])'.preg_quote($term,'/').'(?![\pL])/iu',$text))$out[$name]=$name;}return array_values($out);
}
function query_url(string $base, array $params) { return $base . '?' . http_build_query($params, '', '&', PHP_QUERY_RFC3986); }
function y_of($value) { if (preg_match('/\b(1[5-9]\d{2}|20\d{2})\b/', (string)$value, $m)) return (int)$m[1]; return null; }
function source_author_name($person): string {
    if(is_string($person))return trim($person);
    if(!is_array($person))return '';
    $given=trim((string)($person['given']??$person['givenName']??$person['firstName']??$person['first_name']??''));
    $family=trim((string)($person['family']??$person['familyName']??$person['lastName']??$person['last_name']??$person['surname']??''));
    $suffix=trim((string)($person['suffix']??$person['nameSuffix']??''));
    $structured=trim($given.' '.$family.($suffix!==''?' '.$suffix:''));
    $full=trim((string)($person['fullName']??$person['full_name']??$person['display_name']??$person['displayName']??$person['CollectiveName']??$person['collectiveName']??''));
    if($structured!==''&&($full===''||strlen($structured)>=strlen($full)))return $structured;
    if($full!=='')return $full;
    return trim((string)($person['name']??$person['$']??$person['creatorName']??''));
}
function authors(array $people): array {
    $out=[];$seen=[];foreach($people as $person){$name=source_author_name($person);$key=strtolower($name);if($name!==''&&!isset($seen[$key])){$out[]=$name;$seen[$key]=true;}}return $out;
}
function author_list_score(array $people): int {
    $score=0;foreach($people as $person){preg_match_all('/[\p{L}\p{N}]/u',(string)$person,$letters);$score+=count($letters[0]);}return $score;
}
function prefer_complete_authors(array $current,array $candidate): bool {
    if(count($candidate)!==count($current))return count($candidate)>count($current);
    return author_list_score($candidate)>author_list_score($current);
}
function pubmed_full_author_names(array $ids): array {
    if(!$ids||!function_exists('simplexml_load_string'))return [];
    try {
        $xml=request_text(query_url('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi',['db'=>'pubmed','id'=>implode(',',$ids),'retmode'=>'xml']));
        $previous=libxml_use_internal_errors(true);
        $document=simplexml_load_string($xml,'SimpleXMLElement',LIBXML_NONET|LIBXML_NOCDATA);
        libxml_clear_errors();libxml_use_internal_errors($previous);
        if(!$document)return [];
        $byId=[];
        foreach($document->PubmedArticle as $article){
            $id=trim((string)$article->MedlineCitation->PMID);$names=[];
            foreach($article->MedlineCitation->Article->AuthorList->Author as $author){
                $name=source_author_name(['given'=>(string)$author->ForeName,'family'=>(string)$author->LastName,'suffix'=>(string)$author->Suffix,'fullName'=>(string)$author->CollectiveName]);
                if($name!=='')$names[]=$name;
            }
            if($id!==''&&$names)$byId[$id]=$names;
        }
        return $byId;
    } catch(Throwable $ignored) { return []; }
}
function record($title, array $people, string $source, $year=null, string $journal='', string $doi='', string $url='') {
    if (is_array($title)) $title=$title[0]??''; $title=trim((string)$title);
    return ['title'=>$title, 'authors'=>authors($people), 'email'=>'', 'countries'=>[], 'source'=>$source, 'year'=>(int)$year ?: y_of($year), 'journal'=>$journal, 'doi'=>$doi,
        'url'=>$url ?: ($doi ? 'https://doi.org/'.preg_replace('~^https?://(dx\.)?doi\.org/~i','',$doi) : '')];
}
function pubmed(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED; $s=request_json(query_url('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi',['db'=>'pubmed','term'=>$q,'mindate'=>"$from/01/01",'maxdate'=>"$to/12/31",'datetype'=>'pdat','retstart'=>$offset,'retmax'=>$limit,'retmode'=>'json','sort'=>'relevance']));
    $SOURCE_TOTALS['PubMed']=(int)($s['esearchresult']['count']??0);
    $ids=$s['esearchresult']['idlist']??[];$SOURCE_CONSUMED['PubMed']=count($ids); if (!$ids) return [];
    $summaries=[];$fullNames=[];
    foreach(array_chunk($ids,100) as $idChunk){$summary=request_json(query_url('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi',['db'=>'pubmed','id'=>implode(',',$idChunk),'retmode'=>'json']));foreach($idChunk as $id)$summaries[$id]=$summary['result'][$id]??[];$fullNames+=pubmed_full_author_names($idChunk);}
    $out=[];
    foreach($ids as $id){$x=$summaries[$id]??[];$doi='';foreach(($x['articleids']??[]) as $a)if(($a['idtype']??'')==='doi'){$doi=$a['value'];break;}
        $people=$fullNames[$id]??array_column($x['authors']??[],'name');$r=record($x['title']??'',$people,'PubMed',$x['pubdate']??'',$x['fulljournalname']??'',$doi,"https://pubmed.ncbi.nlm.nih.gov/$id/");$affiliations=[];foreach(($x['authors']??[]) as $author)foreach(($author['affiliations']??[]) as $affiliation){if(is_string($affiliation))$affiliations[]=$affiliation;elseif(is_array($affiliation))$affiliations[]=$affiliation['name']??'';}if(!empty($x['affiliation']))$affiliations[]=$x['affiliation'];$r['countries']=countries_from_affiliations($affiliations);$out[]=$r;}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function europe_pmc(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED; $d=request_json(query_url('https://www.ebi.ac.uk/europepmc/webservices/rest/search',['query'=>"($q) AND FIRST_PDATE:[$from-01-01 TO $to-12-31]",'format'=>'json','page'=>intdiv($offset,$limit)+1,'pageSize'=>$limit,'resultType'=>'core']));$SOURCE_TOTALS['Europe PMC']=(int)($d['hitCount']??0);$rows=$d['resultList']['result']??[];$SOURCE_CONSUMED['Europe PMC']=count($rows);$out=[];
    foreach($rows as $x){$aa=$x['authorList']['author']??[];if(!is_array($aa))$aa=[];if(isset($aa['fullName'])||isset($aa['firstName']))$aa=[$aa];$people=$aa;if(!$people&&!empty($x['authorString']))$people=preg_split('/\s*,\s*/',$x['authorString']);
        $url=!empty($x['pmid'])?'https://europepmc.org/article/MED/'.$x['pmid']:(!empty($x['pmcid'])?'https://europepmc.org/article/PMC/'.$x['pmcid']:'');
        $r=record($x['title']??'',$people,'Europe PMC',$x['firstPublicationDate']??$x['pubYear']??'',$x['journalTitle']??'',$x['doi']??'',$url);$affiliations=[];foreach($aa as $author){$details=$author['authorAffiliationDetailsList']['authorAffiliation']??[];if(is_array($details)&&isset($details['affiliation']))$details=[$details];foreach($details as $detail){if(is_string($detail))$affiliations[]=$detail;elseif(is_array($detail)&&!empty($detail['affiliation']))$affiliations[]=$detail['affiliation'];}}$r['countries']=countries_from_affiliations($affiliations);$out[]=$r;}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function openalex(string $q,int $from,int $to,int $offset=0,int $limit=100,string $cursor='') {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED,$SOURCE_NEXT_CURSORS;
    $key=trim((string)getenv('OPENALEX_API_KEY'));if(!$key&&$offset>=10000)throw new RuntimeException('OpenAlex keyless paging is limited to 10,000 results. Configure OPENALEX_API_KEY to continue with cursor pagination.');$chunk=max(1,min(100,$limit));$params=['search'=>$q,'filter'=>"from_publication_date:$from-01-01,to_publication_date:$to-12-31",'per_page'=>$chunk,'select'=>'id,doi,title,publication_year,authorships,primary_location,best_oa_location'];
    if($key){$params['cursor']=$cursor!==''?$cursor:'*';$params['sort']='publication_date:desc';}else{$params['page']=intdiv($offset,$chunk)+1;}
    $contact=trim((string)getenv('CHITRAGUPT_CONTACT_EMAIL'));if(filter_var($contact,FILTER_VALIDATE_EMAIL))$params['mailto']=$contact;
    $d=request_json(query_url('https://api.openalex.org/works',$params));$rows=$d['results']??[];$SOURCE_TOTALS['OpenAlex']=(int)($d['meta']['count']??0);$SOURCE_CONSUMED['OpenAlex']=count($rows);$out=[];
    if($key){$next=(string)($d['meta']['next_cursor']??'');if($next!==''&&$next!==($cursor!==''?$cursor:'*'))$SOURCE_NEXT_CURSORS['OpenAlex']=$next;}
    foreach($rows as $x){$people=[];$countryCodes=[];foreach(($x['authorships']??[]) as $a){$people[]=$a['author']['display_name']??'';foreach(($a['institutions']??[]) as $institution)if(!empty($institution['country_code']))$countryCodes[]=$institution['country_code'];foreach(($a['countries']??[]) as $code)$countryCodes[]=$code;}$loc=$x['best_oa_location']['landing_page_url']??$x['best_oa_location']['pdf_url']??$x['primary_location']['landing_page_url']??$x['id']??'';$r=record($x['title']??'',$people,'OpenAlex',$x['publication_year']??null,$x['primary_location']['source']['display_name']??'',$x['doi']??'',$x['doi']??$loc);$r['countries']=countries_from_codes($countryCodes);$out[]=$r;}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}function sciencedirect_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;
    $key=trim((string)getenv('ELSEVIER_API_KEY'));if($key==='')throw new RuntimeException('ScienceDirect needs an Elsevier API key.');
    $count=10;foreach([10,25,50,100] as $allowed)if($allowed<=max(1,$limit))$count=$allowed;
    $query='('.$q.') AND PUBYEAR > '.($from-1).' AND PUBYEAR < '.($to+1);
    $url=query_url('https://api.elsevier.com/content/search/sciencedirect',['query'=>$query,'start'=>max(0,$offset),'count'=>$count]);
    $data=request_json($url,['X-ELS-APIKey: '.$key,'Accept: application/json']);
    $results=$data['search-results']??[];$entries=$results['entry']??[];if(isset($entries['dc:title']))$entries=[$entries];if(!is_array($entries))$entries=[];
    $SOURCE_TOTALS['ScienceDirect']=(int)($results['opensearch:totalResults']??count($entries));$SOURCE_CONSUMED['ScienceDirect']=count($entries);$out=[];
    foreach($entries as $entry){
        $people=$entry['authors']['author']??$entry['dc:creator']??[];if(!is_array($people))$people=[$people];$names=[];
        foreach($people as $person)$names[]=source_author_name($person);
        $doi=trim((string)($entry['prism:doi']??''));if(!$doi&&preg_match('/^DOI:\s*(.+)$/i',(string)($entry['dc:identifier']??''),$m))$doi=trim($m[1]);
        $url='';$links=$entry['link']??[];if(isset($links['@ref']))$links=[$links];foreach($links as $link)if(($link['@ref']??'')==='scidir'){$url=$link['@href']??'';break;}
        if(!$url)$url=$entry['prism:url']??($doi?'https://doi.org/'.$doi:'');
        $out[]=record($entry['dc:title']??'',$names,'ScienceDirect',$entry['prism:coverDate']??null,$entry['prism:publicationName']??'',$doi,$url);
    }
    return array_values(array_filter($out,fn($r)=>$r['title']!==''));
}
function crossref(string $q,int $from,int $to,int $offset=0,int $limit=100,bool $mdpiOnly=false,string $cursor='') {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED,$SOURCE_NEXT_CURSORS;
    $name=$mdpiOnly?'MDPI':'Crossref';$filter="from-pub-date:$from-01-01,until-pub-date:$to-12-31,type:journal-article";if($mdpiOnly)$filter.=',prefix:10.3390';
    $rows=max(1,min(1000,$limit));$d=request_json(query_url('https://api.crossref.org/works',['query'=>$q,'filter'=>$filter,'cursor'=>$cursor!==''?$cursor:'*','rows'=>$rows,'select'=>'DOI,title,author,published,published-print,published-online,container-title,publisher,URL,type']));$message=$d['message']??[];$items=$message['items']??[];$SOURCE_TOTALS[$name]=(int)($message['total-results']??0);$SOURCE_CONSUMED[$name]=count($items);$next=(string)($message['next-cursor']??'');if($next!==''&&$next!==($cursor!==''?$cursor:'*'))$SOURCE_NEXT_CURSORS[$name]=$next;$out=[];
    foreach($items as $x){$doi=$x['DOI']??'';$date=$x['published']['date-parts'][0][0]??$x['published-online']['date-parts'][0][0]??$x['published-print']['date-parts'][0][0]??null;$r=record($x['title']??'',$x['author']??[],'Crossref',$date,$x['container-title'][0]??$x['publisher']??'',$doi,$x['URL']??'');$affiliations=[];foreach(($x['author']??[]) as $author)foreach(($author['affiliation']??[]) as $affiliation)if(!empty($affiliation['name']))$affiliations[]=$affiliation['name'];$r['countries']=countries_from_affiliations($affiliations);$out[]=$r;}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}function semanticscholar(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED; $out=[];$heads=[];if(getenv('SEMANTIC_SCHOLAR_API_KEY'))$heads[]='x-api-key: '.getenv('SEMANTIC_SCHOLAR_API_KEY');$chunk=min(100,$limit);for($skip=0;$skip<$limit;$skip+=$chunk){$url=query_url('https://api.semanticscholar.org/graph/v1/paper/search',['query'=>$q,'year'=>"$from-$to",'offset'=>$offset+$skip,'limit'=>$chunk,'fields'=>'title,authors,year,venue,externalIds,url']);$d=request_json($url,$heads);$SOURCE_TOTALS['Semantic Scholar']=(int)($d['total']??0);$SOURCE_CONSUMED['Semantic Scholar']=($SOURCE_CONSUMED['Semantic Scholar']??0)+count($d['data']??[]);foreach(($d['data']??[]) as $x){$people=$x['authors']??[];$doi=$x['externalIds']['DOI']??'';$out[]=record($x['title']??'',$people,'Semantic Scholar',$x['year']??null,$x['venue']??'',$doi,$x['url']??'');}if(count($d['data']??[])<$chunk)break;}return $out;
}
function openaire(string $q,int $from,int $to,int $offset=0,int $limit=100,string $cursor='') {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED,$SOURCE_NEXT_CURSORS;
    $params=['search'=>$q,'filter'=>"type:publication,fromPublicationYear:$from,toPublicationYear:$to",'page_size'=>max(1,min(100,$limit)),'cursor'=>$cursor!==''?$cursor:'*'];$d=request_json(query_url('https://api.openaire.eu/graph/v4/research-products',$params));$rows=$d['results']??[];$header=$d['header']??[];$SOURCE_TOTALS['OpenAIRE']=(int)($header['numFound']??$header['total']??$d['total']??count($rows));$SOURCE_CONSUMED['OpenAIRE']=count($rows);$next=(string)($header['nextCursor']??'');if($next!==''&&$next!==($cursor!==''?$cursor:'*'))$SOURCE_NEXT_CURSORS['OpenAIRE']=$next;$out=[];
    foreach($rows as $x){$ids=array_merge($x['pids']??[],$x['identifiers']??[]);$doi='';foreach($ids as $id)if(strtolower($id['scheme']??$id['type']??'')==='doi'){$doi=$id['value']??'';break;}$people=[];foreach(($x['authors']??$x['contributors']??[]) as $a)$people[]=$a;$link=$x['instances'][0]['urls'][0]??'';$r=record($x['mainTitle']??$x['title']['value']??$x['title']??'',$people,'OpenAIRE',$x['publicationDate']??$x['date']??$x['year']??null,$x['journal']['name']??$x['venue']??$x['publisher']??'',$doi,$link);$affiliations=[];foreach(($x['authors']??[]) as $author)foreach(($author['affiliations']??[]) as $affiliation){if(is_string($affiliation))$affiliations[]=$affiliation;elseif(is_array($affiliation))$affiliations[]=$affiliation['name']??$affiliation['affiliation']??'';}$r['countries']=countries_from_affiliations($affiliations);$out[]=$r;}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}function arxiv(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED; $url=query_url('https://export.arxiv.org/api/query',['search_query'=>"all:$q AND submittedDate:[{$from}01010000 TO {$to}12312359]",'start'=>$offset,'max_results'=>$limit,'sortBy'=>'relevance','sortOrder'=>'descending']);
    source_wait($url);    $ch=curl_init($url);curl_setopt_array($ch,[CURLOPT_RETURNTRANSFER=>true,CURLOPT_FOLLOWLOCATION=>true,CURLOPT_CONNECTTIMEOUT=>12,CURLOPT_TIMEOUT=>65,CURLOPT_HTTPHEADER=>['Accept: application/atom+xml','User-Agent: Chitragupt/1.0 (scholarly metadata search)']]);$xml=curl_exec($ch);$status=(int)curl_getinfo($ch,CURLINFO_RESPONSE_CODE);$err=curl_error($ch);curl_close($ch);if($xml===false)throw new RuntimeException('Could not connect to arXiv: '.$err);if($status<200||$status>=300)throw new RuntimeException('arXiv returned HTTP '.$status.'.');
    if(preg_match('~<opensearch:totalResults>(\d+)</opensearch:totalResults>~',$xml,$tm))$SOURCE_TOTALS['arXiv']=(int)$tm[1];$out=[];preg_match_all('~<entry>(.*?)</entry>~s',$xml,$entries);$SOURCE_CONSUMED['arXiv']=count($entries[1]??[]);foreach($entries[1]??[] as $entry){$get=function(string $tag)use($entry){if(preg_match('~<'.$tag.'(?:\s[^>]*)?>(.*?)</'.$tag.'>~s',$entry,$m))return html_entity_decode(strip_tags($m[1]),ENT_QUOTES|ENT_XML1,'UTF-8');return '';};$people=[];preg_match_all('~<author>\s*<name>(.*?)</name>\s*</author>~s',$entry,$am);foreach($am[1]??[] as $n)$people[]=html_entity_decode($n,ENT_QUOTES|ENT_XML1,'UTF-8');$out[]=record(preg_replace('/\s+/',' ',$get('title')),$people,'arXiv',$get('published'),'arXiv preprint','',$get('id'));}return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}

function eric_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;
    $quoted=str_replace(['\\','"'],['\\\\','\\"'],$q);
    $search='(title:"'.$quoted.'" OR description:"'.$quoted.'") AND publicationdateyear:['.$from.' TO '.$to.']';
    $data=request_json(query_url('https://api.ies.ed.gov/eric/',['search'=>$search,'format'=>'json','rows'=>min(100,$limit),'start'=>$offset]));
    $response=$data['response']??$data;$rows=$response['docs']??$data['docs']??[];$SOURCE_TOTALS['ERIC']=(int)($response['numFound']??$data['numFound']??count($rows));$SOURCE_CONSUMED['ERIC']=count($rows);$out=[];
    foreach($rows as $x){$people=$x['author']??[];if(!is_array($people))$people=[$people];$year=$x['publicationdateyear']??$x['publicationDateYear']??$x['year']??null;$id=(string)($x['id']??$x['documentid']??'');$url=$x['url']??'';if(is_array($url))$url=$url[0]??'';$out[]=record($x['title']??'',$people,'ERIC',$year,$x['source']??$x['publicationtype']??'ERIC record',$x['doi']??'',(string)$url?:($id?'https://eric.ed.gov/?id='.rawurlencode($id):''));}
    return array_values(array_filter($out,function($r)use($from,$to){return $r['title']!==''&&(!$r['year']||($r['year']>=$from&&$r['year']<=$to));}));
}
function dblp_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;
    $data=request_json(query_url('https://dblp.org/search/publ/api',['q'=>$q,'format'=>'json','h'=>min(1000,max(1,$limit)),'f'=>$offset,'c'=>0]));
    $hits=$data['result']['hits']??[];$rows=$hits['hit']??[];if(isset($rows['info']))$rows=[$rows];$SOURCE_TOTALS['DBLP']=(int)($hits['@total']??$hits['total']??($offset+count($rows)));$SOURCE_CONSUMED['DBLP']=count($rows);$out=[];
    foreach($rows as $hit){$x=$hit['info']??$hit;$people=$x['authors']['author']??[];if(!is_array($people)||isset($people['text'])||isset($people['#text'])||isset($people['@pid']))$people=[$people];$names=[];foreach($people as $person){if(is_string($person))$names[]=$person;elseif(is_array($person))$names[]=$person['text']??$person['#text']??$person['name']??'';}$out[]=record($x['title']??'',$names,'DBLP',$x['year']??null,$x['venue']??$x['journal']??$x['booktitle']??'',$x['doi']??'',$x['url']??$x['ee']??(!empty($x['key'])?'https://dblp.org/rec/'.$x['key'].'.html':''));}
    return array_values(array_filter($out,function($r)use($from,$to){return $r['title']!==''&&$r['year']&&$r['year']>=$from&&$r['year']<=$to;}));
}
function inspire_hep_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;
    $query='('.$q.') AND earliest_date:['.$from.'-01-01 TO '.$to.'-12-31]';
    $data=request_json(query_url('https://inspirehep.net/api/literature',['q'=>$query,'size'=>min(100,$limit),'page'=>max(1,intdiv($offset,max(1,min(100,$limit)))+1),'sort'=>'mostrecent','fields'=>'titles,authors.full_name,dois.value,publication_info,earliest_date,preprint_date,arxiv_eprints.value']));
    $hits=$data['hits']??[];$rows=$hits['hits']??[];$SOURCE_TOTALS['INSPIRE-HEP']=(int)($hits['total']['value']??$hits['total']??count($rows));$SOURCE_CONSUMED['INSPIRE-HEP']=count($rows);$out=[];
    foreach($rows as $hit){$m=$hit['metadata']??[];$title=$m['titles'][0]['title']??$m['titles'][0]['source']??'';$people=[];foreach(($m['authors']??[]) as $author)$people[]=$author['full_name']??$author['name']??'';$doi=$m['dois'][0]['value']??'';$publication=$m['publication_info'][0]??[];$arxiv=$m['arxiv_eprints'][0]['value']??'';$year=$m['earliest_date']??$m['preprint_date']??$publication['year']??null;$url=$doi?'https://doi.org/'.$doi:($arxiv?'https://arxiv.org/abs/'.$arxiv:'https://inspirehep.net/literature/'.($hit['id']??''));$out[]=record($title,$people,'INSPIRE-HEP',$year,$publication['journal_title']??'INSPIRE literature',$doi,$url);}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function osti_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;
    $page=max(1,intdiv($offset,max(1,min(100,$limit)))+1);
    $data=request_json(query_url('https://www.osti.gov/api/v1/records',['q'=>$q,'publication_date_start'=>'01/01/'.$from,'publication_date_end'=>'12/31/'.$to,'rows'=>min(100,$limit),'page'=>$page,'sort'=>'publication_date','order'=>'desc']));
    $rows=(isset($data[0])&&is_array($data[0]))?$data:($data['records']??$data['results']??[]);$SOURCE_CONSUMED['OSTI.gov']=count($rows);$reportedTotal=$data['total']??$data['numFound']??null;$SOURCE_TOTALS['OSTI.gov']=$reportedTotal!==null?(int)$reportedTotal:($offset+count($rows)+(count($rows)>=min(100,$limit)?1:0));$out=[];
    foreach($rows as $x){$people=$x['authors']??$x['author']??[];if(!is_array($people))$people=[$people];$names=[];foreach($people as $person)$names[]=is_string($person)?$person:($person['name']??$person['full_name']??'');$id=$x['osti_id']??$x['id']??'';$doi=$x['doi']??'';$year=$x['publication_date']??$x['date']??$x['year']??null;$url=$x['url']??$x['landing_page_url']??($id?'https://www.osti.gov/biblio/'.rawurlencode((string)$id):($doi?'https://doi.org/'.$doi:''));$out[]=record($x['title']??'',$names,'OSTI.gov',$year,$x['journal_name']??$x['publication_name']??$x['publisher']??'',$doi,$url);}
    return array_values(array_filter($out,function($r)use($from,$to){return $r['title']!==''&&(!$r['year']||($r['year']>=$from&&$r['year']<=$to));}));
}
function pubag_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;
    $key=trim((string)getenv('PUBAG_API_KEY'));if($key==='')throw new RuntimeException('PubAg requires a Data.gov API key. Configure PUBAG_API_KEY.');
    $page=max(1,intdiv($offset,max(1,min(100,$limit)))+1);
    $url=query_url('https://pubagapi.nal.usda.gov/rest/search',['query'=>$q,'_format'=>'json','page'=>$page,'items_per_page'=>min(100,max(10,$limit))]);
    $data=request_json($url,['X-Api-Key: '.$key,'Accept: application/json']);$rows=$data['results']??[];$SOURCE_TOTALS['PubAg']=(int)($data['pager']['total_results']??count($rows));$SOURCE_CONSUMED['PubAg']=count($rows);$out=[];
    foreach($rows as $x){$people=$x['author']??[];if(!is_array($people))$people=[$people];$doi=$x['doi']??'';$year=$x['publication_year']??$x['date']??null;$out[]=record($x['title']??'',$people,'PubAg',$year,$x['journal_name']??$x['publisher']??'',$doi,$x['url']??$x['handle_url']??$x['pmid_url']??($doi?'https://doi.org/'.$doi:''));}
    return array_values(array_filter($out,function($r)use($from,$to){return $r['title']!==''&&(!$r['year']||($r['year']>=$from&&$r['year']<=$to));}));
}
function nasa_ads_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;
    $key=trim((string)getenv('NASA_ADS_API_TOKEN'));if($key==='')throw new RuntimeException('NASA ADS requires an API token. Configure NASA_ADS_API_TOKEN.');
    $url=query_url('https://api.adsabs.harvard.edu/v1/search/query',['q'=>'('.$q.') AND year:['.$from.' TO '.$to.']','fl'=>'title,author,pubdate,doi,bibcode,pub','rows'=>min(100,$limit),'start'=>$offset]);
    $data=request_json($url,['Authorization: Bearer '.$key,'Accept: application/json']);$response=$data['response']??[];$rows=$response['docs']??[];$SOURCE_TOTALS['NASA ADS']=(int)($response['numFound']??count($rows));$SOURCE_CONSUMED['NASA ADS']=count($rows);$out=[];
    foreach($rows as $x){$title=$x['title']??'';if(is_array($title))$title=$title[0]??'';$dois=$x['doi']??[];if(!is_array($dois))$dois=[$dois];$bibcode=$x['bibcode']??'';$url=$bibcode?'https://ui.adsabs.harvard.edu/abs/'.rawurlencode($bibcode).'/abstract':'';$out[]=record($title,$x['author']??[],'NASA ADS',$x['pubdate']??null,$x['pub']??'',$dois[0]??'',$url);}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function ieee_xplore_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;
    $key=trim((string)getenv('IEEE_XPLORE_API_KEY'));if($key==='')throw new RuntimeException('IEEE Xplore requires an API key. Configure IEEE_XPLORE_API_KEY.');
    $url=query_url('https://ieeexploreapi.ieee.org/api/v1/search/articles',['apikey'=>$key,'format'=>'json','querytext'=>$q,'start_year'=>$from,'end_year'=>$to,'max_records'=>min(200,$limit),'start_record'=>$offset+1]);
    $data=request_json($url);$rows=$data['articles']??[];$SOURCE_TOTALS['IEEE Xplore']=(int)($data['total_records']??count($rows));$SOURCE_CONSUMED['IEEE Xplore']=count($rows);$out=[];
    foreach($rows as $x){$people=$x['authors']['authors']??$x['authors']??[];if(!is_array($people))$people=[$people];$names=[];foreach($people as $person)$names[]=is_string($person)?$person:($person['full_name']??$person['fullName']??$person['name']??'');$doi=$x['doi']??'';$out[]=record($x['title']??$x['article_title']??'',$names,'IEEE Xplore',$x['publication_year']??$x['publicationYear']??null,$x['publication_title']??$x['publicationTitle']??'',$doi,$x['html_url']??$x['pdf_url']??($doi?'https://doi.org/'.$doi:''));}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function springer_nature_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;
    $key=trim((string)getenv('SPRINGER_NATURE_API_KEY'));if($key==='')throw new RuntimeException('Springer Nature requires an API key. Configure SPRINGER_NATURE_API_KEY.');
    $quoted=str_replace('"','\\"',$q);$url=query_url('https://api.springernature.com/meta/v2/json',['api_key'=>$key,'q'=>'keyword:"'.$quoted.'" AND date:['.$from.'-01-01 TO '.$to.'-12-31]','s'=>$offset+1,'p'=>min(100,$limit)]);
    $data=request_json($url);$rows=$data['records']??[];$SOURCE_TOTALS['Springer Nature']=(int)($data['result'][0]['total']??count($rows));$SOURCE_CONSUMED['Springer Nature']=count($rows);$out=[];
    foreach($rows as $x){$people=$x['creator']??$x['creators']??[];if(!is_array($people))$people=[$people];$names=[];foreach($people as $person)$names[]=is_string($person)?$person:($person['creator']??$person['name']??'');$doi=$x['doi']??'';$urls=$x['url']??[];$articleUrl='';if(is_array($urls)){foreach($urls as $link)if(($link['format']??'')==='html'&&!empty($link['value'])){$articleUrl=$link['value'];break;}if(!$articleUrl)$articleUrl=$urls[0]['value']??'';}elseif(is_string($urls))$articleUrl=$urls;$out[]=record($x['title']??'',$names,'Springer Nature',$x['publicationDate']??$x['onlineDate']??$x['printDate']??null,$x['journalTitle']??$x['publicationName']??$x['bookTitle']??'',$doi,$articleUrl?:($doi?'https://doi.org/'.$doi:''));}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}

function public_https_url(string $value) {
    $p=parse_url($value);if(!$p||!in_array(strtolower($p['scheme']??''),['https','http'],true)||empty($p['host'])||isset($p['user'])||isset($p['pass'])||(isset($p['port'])&&(int)$p['port']!==443))return null;
    if(strtolower($p['scheme'])==='http')$value='https://'.substr($value,7);$host=strtolower(trim($p['host'],'[]'));
    if(filter_var($host,FILTER_VALIDATE_IP)){if(filter_var($host,FILTER_VALIDATE_IP,FILTER_FLAG_IPV6)||!filter_var($host,FILTER_VALIDATE_IP,FILTER_FLAG_NO_PRIV_RANGE|FILTER_FLAG_NO_RES_RANGE))return null;}
    else{$ips=gethostbynamel($host)?:[];if(!$ips)return null;foreach($ips as $ip)if(!filter_var($ip,FILTER_VALIDATE_IP,FILTER_FLAG_IPV4|FILTER_FLAG_NO_PRIV_RANGE|FILTER_FLAG_NO_RES_RANGE))return null;}
    return $value;
}
function public_https_ipv4(string $value): ?string {
    $parts=parse_url($value);$host=strtolower(trim((string)($parts['host']??''),'[]'));if(!$host)return null;
    if(filter_var($host,FILTER_VALIDATE_IP,FILTER_FLAG_IPV4))return filter_var($host,FILTER_VALIDATE_IP,FILTER_FLAG_NO_PRIV_RANGE|FILTER_FLAG_NO_RES_RANGE)?$host:null;
    $records=@dns_get_record($host,DNS_A);$ips=[];foreach($records?:[] as $record)if(!empty($record['ip']))$ips[]=$record['ip'];if(!$ips)return null;
    foreach($ips as $ip)if(!filter_var($ip,FILTER_VALIDATE_IP,FILTER_FLAG_IPV4|FILTER_FLAG_NO_PRIV_RANGE|FILTER_FLAG_NO_RES_RANGE))return null;
    return $ips[0];
}
function email_candidates(string $source) {
    $source=html_entity_decode($source,ENT_QUOTES|ENT_HTML5,'UTF-8');
    $source=preg_replace_callback('~\\\\u([0-9a-f]{4})~i',function($m){return html_entity_decode('&#x'.$m[1].';',ENT_QUOTES|ENT_HTML5,'UTF-8');},$source);
    $source=preg_replace_callback('~\\\\x([0-9a-f]{2})~i',function($m){return chr(hexdec($m[1]));},$source);
    $segments=[$source];
    if(preg_match('~<front\b[^>]*>(.*?)</front>~is',$source,$front))array_unshift($segments,$front[1]);
    $allEmails=[];
    foreach($segments as $scannable){
        $candidates=[];
        if(preg_match_all("~data-cfemail=[\"']([0-9a-f]+)[\"']~i",$scannable,$cfmatches)){
            foreach($cfmatches[1] as $hex){
                $key=hexdec(substr($hex,0,2));$decoded='';
                for($j=2;$j<strlen($hex);$j+=2)$decoded.=chr(hexdec(substr($hex,$j,2))^$key);
                $candidates[]=$decoded;
            }
        }
        if(preg_match_all("~(?:mailto:|(?:data-)?(?:author[-_])?email\\s*=\\s*[\"'])((?:[^\"'\\s<>?]+))~i",$scannable,$found))$candidates=array_merge($candidates,$found[1]);
        $plain=strip_tags(preg_replace('~<[^>]+>~',' ',$scannable));
        foreach([$scannable,$plain] as $text){
            $text=preg_replace('/\\s*(?:\\[at\\]|\\(at\\)|\\{at\\}|\\s+at\\s+)\\s*/i','@',$text);
            $text=preg_replace('/\\s*(?:\\[dot\\]|\\(dot\\)|\\{dot\\}|\\s+dot\\s+)\\s*/i','.',$text);
            if(preg_match_all('/[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}/i',$text,$matches))$candidates=array_merge($candidates,$matches[0]);
        }
        foreach($candidates as $candidate){
            $candidate=rawurldecode(trim(preg_replace('/^mailto:/i','',$candidate)));
            if(preg_match_all('/[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}/i',$candidate,$matches))
                foreach($matches[0] as $email)if(usable_author_email($email))$allEmails[strtolower($email)]=$email;
        }
    }
    return array_values($allEmails);
}
function biorxiv_search(string $q,int $from,int $to,int $offset=0,int $limit=100,string $server='biorxiv') {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;$name=$server==='medrxiv'?'medRxiv':'bioRxiv';$filter="from-pub-date:$from-01-01,until-pub-date:$to-12-31,type:posted-content,prefix:10.1101";$url=query_url('https://api.crossref.org/works',['query'=>$q,'filter'=>$filter,'offset'=>$offset,'rows'=>min(100,$limit),'select'=>'DOI,title,author,published,container-title,publisher,URL,type']);$data=request_json($url);$message=$data['message']??[];$SOURCE_TOTALS[$name]=(int)($message['total-results']??0);$rawItems=$message['items']??[];$SOURCE_CONSUMED[$name]=count($rawItems);$out=[];
    foreach($rawItems as $item){$doi=$item['DOI']??'';$link=strtolower((string)($item['URL']??''));$publisher=strtolower((string)($item['publisher']??''));$match=strpos($link,$server.'.org')!==false||strpos($publisher,$server)!==false;if(!$match)continue;$year=$item['published']['date-parts'][0][0]??null;$articleUrl=$item['URL']??('https://'.$server.'.org/content/'.$doi);$out[]=record($item['title']??'', $item['author']??[],$name,$year,$item['container-title'][0]??$name,$doi,$articleUrl);}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function doaj_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;$page=max(1,intdiv($offset,max(1,min(100,$limit)))+1);$pageSize=max(1,min(100,$limit));$term=$q.' AND bibjson.year:['.$from.' TO '.$to.']';$data=request_json('https://doaj.org/api/v4/search/articles/'.rawurlencode($term).'?'.http_build_query(['page'=>$page,'pageSize'=>$pageSize],'','&',PHP_QUERY_RFC3986));$rows=$data['results']??[];$SOURCE_TOTALS['DOAJ']=(int)($data['total']??$data['count']??count($rows));$SOURCE_CONSUMED['DOAJ']=count($rows);$out=[];
    foreach($rows as $item){$x=$item['bibjson']??$item;$ids=$x['identifier']??[];if(!is_array($ids))$ids=[];$doi='';foreach($ids as $id)if(strtolower($id['type']??'')==='doi'){$doi=$id['id']??'';break;}$people=[];foreach(($x['author']??[]) as $person)$people[]=$person;$links=$x['link']??[];$url='';foreach($links as $link)if(in_array(strtolower($link['type']??''),['fulltext','full text','fulltext_pdf','html'],true)){$url=$link['url']??'';if($url)break;}$journal=$x['journal']??[];$out[]=record($x['title']??'',$people,'DOAJ',$x['year']??null,$journal['title']??'',$doi,$url?:($doi?'https://doi.org/'.$doi:''));}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function core_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;$key=getenv('CORE_API_KEY');if(!$key)throw new RuntimeException('CORE requires an API key. Configure CORE_API_KEY.');$url=query_url('https://api.core.ac.uk/v3/search/outputs',['q'=>$q.' AND yearPublished:['.$from.' TO '.$to.']','limit'=>max(1,min(100,$limit)),'offset'=>$offset]);$data=request_json($url,['Authorization: Bearer '.$key]);$rows=$data['results']??[];$SOURCE_TOTALS['CORE']=(int)($data['totalHits']??$data['total']??count($rows));$SOURCE_CONSUMED['CORE']=count($rows);$out=[];
    foreach($rows as $x){$people=[];foreach(($x['authors']??[]) as $person)$people[]=$person;$doi='';foreach(($x['identifiers']??[]) as $id)if(strtolower($id['type']??'')==='doi'){$doi=$id['identifier']??'';break;}$doi=$doi?:($x['doi']??'');$email=implode('; ',email_candidates((string)($x['fullText']??'')));$out[]=record($x['title']??'',$people,'CORE',$x['yearPublished']??$x['year']??null,$x['journals'][0]['title']??$x['publisher']??'',$doi,$x['downloadUrl']??$x['sourceFulltextUrls'][0]??$x['doi']??'');$out[count($out)-1]['email']=$email;}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function datacite_search(string $q,int $from,int $to,int $offset=0,int $limit=100,string $cursor='') {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED,$SOURCE_NEXT_CURSORS;
    $pageSize=max(1,min(1000,$limit));$query='('.$q.') AND publicationYear:['.$from.' TO '.$to.']';$params=['query'=>$query,'page[size]'=>$pageSize,'page[cursor]'=>$cursor!==''?$cursor:'1'];$data=request_json(query_url('https://api.datacite.org/dois',$params));$rows=$data['data']??[];$SOURCE_CONSUMED['DataCite']=count($rows);$SOURCE_TOTALS['DataCite']=(int)($data['meta']['total']??count($rows));$nextUrl=(string)($data['links']['next']??'');$nextCursor='';if($nextUrl!==''){parse_str((string)parse_url($nextUrl,PHP_URL_QUERY),$nextParams);$nextCursor=(string)($nextParams['page']['cursor']??'');}if($nextCursor!==''&&$nextCursor!==($cursor!==''?$cursor:'1'))$SOURCE_NEXT_CURSORS['DataCite']=$nextCursor;$out=[];
    foreach($rows as $row){$x=$row['attributes']??[];$type=strtolower($x['types']['resourceTypeGeneral']??'');if($type&&!preg_match('/journal.?article|preprint|conference.?paper|text/',$type))continue;$people=[];foreach(($x['creators']??[]) as $person)$people[]=$person;$out[]=record($x['titles'][0]['title']??'',$people,'DataCite',$x['publicationYear']??null,$x['publisher']??'',$row['id']??'',$x['url']??'');}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}function zenodo_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;$page=max(1,intdiv($offset,25)+1);$size=max(1,min(25,$limit));$data=request_json(query_url('https://zenodo.org/api/records/',['q'=>$q,'type'=>'Publication','page'=>$page,'size'=>$size,'sort'=>'mostrecent']));$hits=$data['hits']??[];$rows=$hits['hits']??[];$SOURCE_CONSUMED['Zenodo']=count($rows);$total=$hits['total']['value']??$hits['total']??count($rows);$SOURCE_TOTALS['Zenodo']=(int)$total;$out=[];
    foreach($rows as $row){$x=$row['metadata']??[];$year=y_of($x['publication_date']??$x['imprint']['date']??'');if($year&&($year<$from||$year>$to))continue;$people=[];foreach(($x['creators']??[]) as $person)$people[]=$person;$doi=$x['doi']??'';$out[]=record($x['title']??'',$people,'Zenodo',$year,$x['journal_title']??$x['journal']['title']??'',$doi,$row['links']['html']??$x['url']??'');}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}
function plos_search(string $q,int $from,int $to,int $offset=0,int $limit=100) {
    global $SOURCE_TOTALS,$SOURCE_CONSUMED;$key=getenv('PLOS_API_KEY');if(!$key)throw new RuntimeException('PLOS requires an API key. Configure PLOS_API_KEY.');$rows=max(1,min(100,$limit));$query='('.$q.') AND publication_date:['.$from.'-01-01T00:00:00Z TO '.$to.'-12-31T23:59:59Z]';$url=query_url('https://api.plos.org/search',['q'=>$query,'fq'=>'doc_type:full','fl'=>'id,title_display,author_display,publication_date,journal,abstract','wt'=>'json','rows'=>$rows,'start'=>$offset,'api_key'=>$key]);$data=request_json($url);$response=$data['response']??[];$docs=$response['docs']??[];$SOURCE_TOTALS['PLOS']=(int)($response['numFound']??count($docs));$SOURCE_CONSUMED['PLOS']=count($docs);$out=[];
    foreach($docs as $x){$doi=$x['id']??'';$journal=(string)($x['journal']??'plosone');$articleUrl='https://journals.plos.org/'.$journal.'/article?id='.rawurlencode($doi);$out[]=record($x['title_display']??'',$x['author_display']??[],'PLOS',year_of($x['publication_date']??''),$journal,$doi,$articleUrl);}
    return array_values(array_filter($out,function($r){return $r['title']!=='';}));
}

function email_json(string $url) {
    $url=source_request_url($url);source_wait($url);$ch=curl_init($url);curl_setopt_array($ch,[CURLOPT_RETURNTRANSFER=>true,CURLOPT_FOLLOWLOCATION=>true,CURLOPT_MAXREDIRS=>2,CURLOPT_CONNECTTIMEOUT=>4,CURLOPT_TIMEOUT=>6,CURLOPT_HTTPHEADER=>['Accept: application/json','User-Agent: Chitragupt/1.0 (public author contact lookup)']]);$body=curl_exec($ch);$status=(int)curl_getinfo($ch,CURLINFO_RESPONSE_CODE);curl_close($ch);if($body===false||$status<200||$status>=300)return []; $json=json_decode($body,true);return is_array($json)?$json:[];
}
function email_text(string $url) {
    $url=source_request_url($url);source_wait($url);$ch=curl_init($url);curl_setopt_array($ch,[CURLOPT_RETURNTRANSFER=>true,CURLOPT_FOLLOWLOCATION=>true,CURLOPT_MAXREDIRS=>2,CURLOPT_CONNECTTIMEOUT=>4,CURLOPT_TIMEOUT=>8,CURLOPT_HTTPHEADER=>['Accept: application/xml,text/xml','User-Agent: Chitragupt/1.0 (public author contact lookup)']]);$body=curl_exec($ch);$status=(int)curl_getinfo($ch,CURLINFO_RESPONSE_CODE);curl_close($ch);return $body!==false&&$status>=200&&$status<300?(string)$body:'';
}
function preprint_fulltext_emails(string $doi) {
    if(!preg_match('~^10\.1101/[^\s<>"\']+$~i',$doi))return [];
    foreach(['biorxiv','medrxiv'] as $server){$data=email_json('https://api.biorxiv.org/details/'.$server.'/'.rawurlencode($doi).'/na/json');$item=$data['collection'][0]??[];$xml=$item['jatsxml']??'';if(!$xml)continue;if(!preg_match('~^https?://~i',$xml))$xml='https://www.'.$server.'.org'.'/'.ltrim($xml,'/');$source=email_text($xml);remember_article_contacts($source);$emails=email_candidates($source);if($emails)return $emails;}
    return [];
}
function plos_fulltext_emails(string $value,string $doi) {
    $path=parse_url($value,PHP_URL_PATH)?:'';if(!preg_match('~^https://journals\.plos\.org/([^/]+)/article(?:/|$)~i',$value,$match))return [];$slug=$match[1];if(!$doi){parse_str(parse_url($value,PHP_URL_QUERY)??'',$params);$doi=$params['id']??'';}if(!$doi)return [];$url='https://journals.plos.org/'.$slug.'/article/file?id='.rawurlencode($doi).'&type=manuscript';$source=email_text($url);remember_article_contacts($source);return email_candidates($source);
}
function unpaywall_fulltext_emails(string $doi) {
    $contact=getenv('UNPAYWALL_EMAIL');if(!$contact||!$doi)return [];$data=email_json(query_url('https://api.unpaywall.org/v2/'.rawurlencode($doi),['email'=>$contact]));$locations=$data['oa_locations']??[];if(!empty($data['best_oa_location']))array_unshift($locations,$data['best_oa_location']);$seen=[];foreach($locations as $location){foreach(['url_for_landing_page','url_for_pdf'] as $field){$url=$location[$field]??'';if(!$url||isset($seen[$url]))continue;$seen[$url]=true;$safe=public_https_url($url);if(!$safe)continue;$source=email_text($safe);remember_article_contacts($source);$emails=email_candidates($source);if($emails)return $emails;}}return [];
}
function open_fulltext_emails(string $doi) {
    if(!preg_match('~^10\\.\\d{4,9}/[^\\s<>"\\x27]+$~i',$doi))return [];
    $collected=[];
    try {
        $result=email_json(query_url('https://www.ebi.ac.uk/europepmc/webservices/rest/search',['query'=>'DOI:'.$doi,'format'=>'json','pageSize'=>1,'resultType'=>'lite']));
        $article=$result['resultList']['result'][0]??[];$pmcid=$article['pmcid']??'';$pmid=$article['pmid']??'';
        if(!$pmid){
            $search=email_json(query_url('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi',['db'=>'pubmed','term'=>$doi.'[AID]','retmax'=>1,'retmode'=>'json']));
            $pmid=$search['esearchresult']['idlist'][0]??'';
        }
        if($pmid&&!$pmcid){
            $summary=email_json(query_url('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi',['db'=>'pubmed','id'=>$pmid,'retmode'=>'json']));
            foreach(($summary['result'][$pmid]['articleids']??[]) as $identifier)if(strtolower($identifier['idtype']??'')==='pmc'){$pmcid=$identifier['value']??'';break;}
        }
        if($pmcid){
            if(!preg_match('/^PMC/i',$pmcid))$pmcid='PMC'.$pmcid;
            $page=email_text('https://pmc.ncbi.nlm.nih.gov/articles/'.$pmcid.'/');remember_article_contacts($page);$collected=array_merge($collected,email_candidates($page));
            $xml=email_text('https://www.ebi.ac.uk/europepmc/webservices/rest/'.$pmcid.'/fullTextXML');remember_article_contacts($xml);$collected=array_merge($collected,email_candidates($xml));
            $bioc=email_text('https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi/BioC_xml/'.rawurlencode($pmcid).'/unicode');remember_article_contacts($bioc);$collected=array_merge($collected,email_candidates($bioc));
        }
        if($pmid){
            $xml=email_text(query_url('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi',['db'=>'pubmed','id'=>$pmid,'retmode'=>'xml']));remember_article_contacts($xml);$collected=array_merge($collected,email_candidates($xml));
        }
    } catch(Throwable $ignored) {}
    return array_values(array_unique($collected));
}
function arxiv_html_emails(string $value,string $doi='') {
    $id='';
    $host=strtolower((string)(parse_url($value,PHP_URL_HOST)??''));
    if(in_array($host,['arxiv.org','www.arxiv.org','export.arxiv.org'],true)){
        $path=(string)(parse_url($value,PHP_URL_PATH)??'');
        if(preg_match('~^/(?:abs|pdf|html)/(.+?)(?:\\.pdf)?$~i',$path,$match))$id=rawurldecode($match[1]);
    }
    if(!$id&&preg_match('~^10\\.48550/arxiv\\.(\\d{4}\\.\\d{4,5})$~i',trim($doi),$match))$id=$match[1];
    if(!$id)return [];
    $id=trim($id,'/');
    if(!preg_match('~^(?:\\d{4}\\.\\d{4,5}|[A-Za-z][A-Za-z0-9.-]*/\\d{7})(?:v\\d+)?$~',$id))return [];
    $path=str_replace('%2F','/',rawurlencode($id));
    $html=email_text('https://arxiv.org/html/'.$path);remember_article_contacts($html,'https://arxiv.org/html/'.$path);
    return $html?email_candidates($html):[];
}
function collect_jsonld_author_pairs($node,array &$pairs): void {
    if(!is_array($node))return;
    $name=trim((string)($node['name']??''));$emailValue=$node['email']??'';$emails=[];
    if(is_string($emailValue))$emails=email_candidates($emailValue);elseif(is_array($emailValue))foreach($emailValue as $value)if(is_string($value))$emails=array_merge($emails,email_candidates($value));
    if($name!==''&&count($emails)===1)$pairs[]=['author'=>$name,'email'=>$emails[0]];
    foreach($node as $value)if(is_array($value))collect_jsonld_author_pairs($value,$pairs);
}
function author_email_pairs(string $source,array $articleAuthors=[],string $articleUrl=''): array {
    $pairs=[];$source=html_entity_decode($source,ENT_QUOTES|ENT_HTML5,'UTF-8');$metaNames=[];$metaEmails=[];
    if(preg_match_all('~<meta\\b[^>]*>~i',$source,$tags))foreach($tags[0] as $tag){
        $attrs=[];if(preg_match_all('~([a-zA-Z_:][-a-zA-Z0-9_:.]*)\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))~',$tag,$matches,PREG_SET_ORDER))foreach($matches as $m)$attrs[strtolower($m[1])]=html_entity_decode($m[2]??$m[3]??$m[4]??'',ENT_QUOTES|ENT_HTML5,'UTF-8');
        $key=strtolower(trim((string)((($attrs['name']??'')?:($attrs['property']??'')))));$value=trim((string)($attrs['content']??''));if($value==='')continue;
        if(in_array($key,['citation_author','dc.creator','dc.creator.name'],true))$metaNames[]=$value;
        if(in_array($key,['citation_author_email','author_email','dc.creator.email'],true)){foreach(email_candidates($value) as $email)$metaEmails[]=$email;}
    }
    if(count($metaNames)>0&&count($metaNames)===count($metaEmails))foreach($metaNames as $i=>$author){$email=$metaEmails[$i]??'';if(trim($author)!==''&&$email!=='')$pairs[]=['author'=>trim($author),'email'=>$email];}
    if(preg_match_all('~<script\\b[^>]*type="application/ld\\+json"[^>]*>(.*?)</script>~is',$source,$jsonScripts))foreach($jsonScripts[1] as $jsonScript){$structured=json_decode(html_entity_decode($jsonScript,ENT_QUOTES|ENT_HTML5,'UTF-8'),true);if(is_array($structured))collect_jsonld_author_pairs($structured,$pairs);}
    if(preg_match_all('~<contrib\\b[^>]*>(.*?)</contrib>~is',$source,$blocks))foreach($blocks[1] as $block){
        $emails=email_candidates($block);if(count($emails)!==1)continue;$author='';
        if(preg_match('~<(?:string-name|name)\\b[^>]*>(.*?)</(?:string-name|name)>~is',$block,$nm)){if(preg_match('~<given-names\\b[^>]*>(.*?)</given-names>~is',$nm[1],$given)&&preg_match('~<surname\\b[^>]*>(.*?)</surname>~is',$nm[1],$family))$author=trim(preg_replace('~\\s+~',' ',strip_tags($given[1]).' '.strip_tags($family[1])));else $author=trim(preg_replace('~\\s+~',' ',html_entity_decode(strip_tags($nm[1]),ENT_QUOTES|ENT_HTML5,'UTF-8')));}
        if($author===''&&preg_match('~<given-names\\b[^>]*>(.*?)</given-names>~is',$block,$given)&&preg_match('~<surname\\b[^>]*>(.*?)</surname>~is',$block,$family))$author=trim(strip_tags($given[1]).' '.strip_tags($family[1]));
        if($author!=='')$pairs[]=['author'=>$author,'email'=>$emails[0]];
    }
    // Match only exact article-supplied author names to nearby explicit email addresses.
    $source=preg_replace('~href="mailto:([^"]+)"~i','$1',$source);$plain=preg_replace('~<(script|style|noscript)\\b[^>]*>.*?</\\1>~is',' ',$source);
    $plain=html_entity_decode(strip_tags(preg_replace('~<[^>]+>~',' ',$plain)),ENT_QUOTES|ENT_HTML5,'UTF-8');
    $plain=preg_replace('/\\s+/u',' ',$plain);
    $authors=array_values(array_filter(array_map(static function($name){return trim((string)$name);},$articleAuthors),static fn($name)=>$name!==''));
    $positions=[];
    foreach($authors as $author){$pattern='~'.preg_replace('/\\s+/u','\\\\s+',preg_quote($author,'~')).'~iu';if(preg_match($pattern,$plain,$m,PREG_OFFSET_CAPTURE))$positions[]=['author'=>$author,'start'=>$m[0][1],'end'=>$m[0][1]+strlen($m[0][0])];}
    usort($positions,static fn($a,$b)=>$a['start']<=>$b['start']);
    $allFound=count($positions)>0;
    if($allFound){for($j=1;$j<count($positions);$j++)if($positions[$j]['start']<=$positions[$j-1]['start']){$allFound=false;break;}}
    if($allFound){foreach($positions as $j=>$entry){$end=$positions[$j+1]['start']??min(strlen($plain),$entry['end']+1200);$segment=substr($plain,$entry['end'],max(0,$end-$entry['end']));$emails=email_candidates($segment);if(count($emails)===1)$pairs[]=['author'=>$entry['author'],'email'=>$emails[0]];}}
    $host=strtolower((string)(parse_url($articleUrl,PHP_URL_HOST)??''));$path=(string)(parse_url($articleUrl,PHP_URL_PATH)??'');
    if(in_array($host,['arxiv.org','www.arxiv.org'],true)&&preg_match('~^/html/~i',$path)&&count($authors)>0&&count($positions)===count($authors)&&$allFound){
        $last=$positions[count($positions)-1];$abstractPos=stripos($plain,'Introduction',(int)($last['end']??0));
        if($abstractPos!==false){$header=substr($plain,0,$abstractPos);$headerEmails=email_candidates($header);$firstEmailPos=$headerEmails?stripos($header,strtolower($headerEmails[0])):false;
            if(count($headerEmails)===count($authors))foreach($authors as $index=>$author)$pairs[]=['author'=>$author,'email'=>$headerEmails[$index]];
        }
    }
    $unique=[];foreach($pairs as $pair){$key=strtolower($pair['email']);$unique[$key]=$pair;}return array_values($unique);
}
function remember_article_contacts(string $source,string $articleUrl=''): void {
    global $ARTICLE_EMAIL_AUTHORS,$ARTICLE_EMAIL_CONTACTS;
    if($source==='')return;
    foreach(author_email_pairs($source,is_array($ARTICLE_EMAIL_AUTHORS??null)?$ARTICLE_EMAIL_AUTHORS:[],$articleUrl) as $pair)$ARTICLE_EMAIL_CONTACTS[strtolower($pair['email'])]=$pair;
}
function article_email_result(array $emails,string $page): array {
    global $ARTICLE_EMAIL_CONTACTS;
    $emails=array_values(array_unique(array_map('strtolower',$emails)));
    $contacts=[];foreach($emails as $email)if(isset($ARTICLE_EMAIL_CONTACTS[$email]))$contacts[]=$ARTICLE_EMAIL_CONTACTS[$email];
    return ['email'=>implode('; ',$emails),'contacts'=>$contacts,'page'=>$page];
}
function article_email(string $value,string $doi='',array $authors=[]) {
    global $ARTICLE_EMAIL_AUTHORS,$ARTICLE_EMAIL_CONTACTS;$ARTICLE_EMAIL_AUTHORS=$authors;$ARTICLE_EMAIL_CONTACTS=[];
    $emails=[];$lookups=[];
    if($doi!=='')$lookups[]=static fn()=>preprint_fulltext_emails($doi);
    $lookups[]=static fn()=>plos_fulltext_emails($value,$doi);
    if($doi!=='')$lookups[]=static fn()=>open_fulltext_emails($doi);
    if($doi!=='')$lookups[]=static fn()=>unpaywall_fulltext_emails($doi);
    $lookups[]=static fn()=>arxiv_html_emails($value,$doi);
    foreach($lookups as $lookup){try{$emails=array_merge($emails,$lookup());}catch(Throwable $ignored){}}
    $emails=array_values(array_unique(array_map('strtolower',$emails)));
    $current=public_https_url($value);
    if(!$current)return $emails?article_email_result($emails,$value):['email'=>'','page'=>$value,'message'=>'The article link could not be checked.'];
    for($i=0;$i<5;$i++){
        $current=public_https_url($current);if(!$current)break;
        $location='';$ch=curl_init($current);
        $host=strtolower(trim((string)parse_url($current,PHP_URL_HOST),'[]'));$port=(int)(parse_url($current,PHP_URL_PORT)?:443);$ip=public_https_ipv4($current);if(!$ip){$lastError='The article host did not resolve to a public IPv4 address.';break;}$resolve=filter_var($host,FILTER_VALIDATE_IP,FILTER_FLAG_IPV4)?[]:[CURLOPT_RESOLVE=>[$host.':'.$port.':'.$ip]];
        curl_setopt_array($ch,[CURLOPT_RETURNTRANSFER=>true,CURLOPT_FOLLOWLOCATION=>false,CURLOPT_PROTOCOLS=>CURLPROTO_HTTPS,CURLOPT_RESOLVE=>$resolve[CURLOPT_RESOLVE]??[],CURLOPT_CONNECTTIMEOUT=>5,CURLOPT_TIMEOUT=>8,CURLOPT_MAXFILESIZE=>2000000,CURLOPT_USERAGENT=>'Chitragupt/1.0 (public author contact lookup)',CURLOPT_HTTPHEADER=>['Accept: text/html,application/xhtml+xml,application/xml,text/xml'],CURLOPT_HEADERFUNCTION=>function($curl,$header)use(&$location){if(stripos($header,'Location:')===0)$location=trim(substr($header,9));return strlen($header);}]);
        $source=curl_exec($ch);$status=(int)curl_getinfo($ch,CURLINFO_RESPONSE_CODE);$err=curl_error($ch);curl_close($ch);
        if(in_array($status,[301,302,303,307,308],true)){
            if(!$location)break;
            if(substr($location,0,2)==='//')$location='https:'.$location;
            elseif(preg_match('~^http://~i',$location))$location=preg_replace('~^http://~i','https://',$location,1);elseif(!preg_match('~^https://~i',$location)){$parts=parse_url($current);$origin='https://'.$parts['host'].(isset($parts['port'])?':'.$parts['port']:'');$location=$origin.(substr($location,0,1)==='/'?$location:rtrim(dirname($parts['path']??'/'),'/').'/'.$location);}
            $current=$location;continue;
        }
        if($source===false){$lastError='Could not open article page: '.$err;break;}
        if($status<200||$status>=300){$lastError='Article page returned HTTP '.$status.'.';break;}
        remember_article_contacts((string)$source,$current);$emails=array_merge($emails,email_candidates((string)$source));
        $path=parse_url($current,PHP_URL_PATH)?:'';
        if(preg_match('~^https://(?:www\.)?mdpi\.com(/[^?#]+)$~i',$current,$mdpi)&&substr($path,-4)!=='/xml'){
            $xmlUrl='https://www.mdpi.com'.$mdpi[1].'/xml';
            try{$xml=request_text($xmlUrl);}catch(Throwable $ignored){$xml='';}
            if(preg_match('/automated check to ensure you are not a robot|verify (?:that )you are not a robot|captcha challenge/i',$xml)&&!$emails)return ['email'=>'','contacts'=>[],'page'=>$current,'error'=>'The publisher requires a verification check, so this article could not be checked automatically.'];
            remember_article_contacts($xml,$xmlUrl);$emails=array_merge($emails,email_candidates($xml));
        }
        break;
    }
    $emails=array_values(array_unique(array_map('strtolower',$emails)));
    if($emails)return article_email_result($emails,$current);
    return ['email'=>'','contacts'=>[],'page'=>$current,'message'=>'No public author email was found in the article page or available open full text.'];
}

$endpoint=$_GET['endpoint']??'';
if($endpoint==='config') answer(['scienceDirectEnabled'=>(bool)getenv('ELSEVIER_API_KEY'),'openAlexEnabled'=>true,'coreEnabled'=>(bool)getenv('CORE_API_KEY'),'plosEnabled'=>(bool)getenv('PLOS_API_KEY'),'pubAgEnabled'=>(bool)getenv('PUBAG_API_KEY'),'nasaAdsEnabled'=>(bool)getenv('NASA_ADS_API_TOKEN'),'ieeeXploreEnabled'=>(bool)getenv('IEEE_XPLORE_API_KEY'),'springerNatureEnabled'=>(bool)getenv('SPRINGER_NATURE_API_KEY'),'unpaywallEnabled'=>(bool)getenv('UNPAYWALL_EMAIL')]);
if($endpoint==='search'){
    $q=trim((string)($_GET['q']??''));if(strlen($q)>300)answer(['error'=>'Search text is too long. Use 300 characters or fewer.'],400);enforce_rate_limit('search',90,60);$currentYear=(int)date('Y');$from=max(1777,min($currentYear,(int)($_GET['from']??2000)));$to=max(1777,min($currentYear,(int)($_GET['to']??$currentYear)));
    $selected=array_filter(explode(',',(string)($_GET['sources']??'PubMed,Europe PMC,OpenAlex,Crossref,MDPI')));if($q===''||$from>$to)answer(['error'=>$q===''?'Enter a search keyword.':'The start year must be before the end year.'],400);
    $offsets=json_decode((string)($_GET['offsets']??'{}'),true);if(!is_array($offsets))$offsets=[];$cursors=json_decode((string)($_GET['cursors']??'{}'),true);if(!is_array($cursors))$cursors=[];$jobs=[];foreach(['PubMed'=>'pubmed','Europe PMC'=>'europe','OpenAlex'=>'openalex','ScienceDirect'=>'sciencedirect','Semantic Scholar'=>'semantic','arXiv'=>'arxiv','OpenAIRE'=>'openaire','DOAJ'=>'doaj','CORE'=>'core','DataCite'=>'datacite','Zenodo'=>'zenodo','PLOS'=>'plos','bioRxiv'=>'biorxiv','medRxiv'=>'medrxiv','ERIC'=>'eric','DBLP'=>'dblp','INSPIRE-HEP'=>'inspire','OSTI.gov'=>'osti','PubAg'=>'pubag','NASA ADS'=>'nasaads','IEEE Xplore'=>'ieee','Springer Nature'=>'springer'] as $name=>$fn)if(in_array($name,$selected,true))$jobs[$name]=$fn;
    if(in_array('Crossref',$selected,true))$jobs['Crossref']='crossref';if(in_array('MDPI',$selected,true))$jobs['MDPI']='mdpi';$SOURCE_TOTALS=[];$SOURCE_CONSUMED=[];$SOURCE_NEXT_CURSORS=[];$groups=[];$counts=[];$notices=[];$starts=[];$nextOffsets=[];$nextCursors=[];$sourceAudit=[];$sourceHasMore=[];$batchLimit=max(1,min(1000,(int)($_GET['limit']??100)));$perSourceLimit=$batchLimit;
    foreach($jobs as $name=>$fn){$starts[$name]=max(0,(int)($offsets[$name]??0));$currentCursor=(string)($cursors[$name]??'');try{switch($fn){case 'pubmed':$items=pubmed($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'europe':$items=europe_pmc($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'openalex':$items=openalex($q,$from,$to,$starts[$name],$perSourceLimit,$currentCursor);break;case 'sciencedirect':$items=sciencedirect_search($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'crossref':$items=crossref($q,$from,$to,$starts[$name],$perSourceLimit,false,$currentCursor);break;case 'mdpi':$items=crossref($q,$from,$to,$starts[$name],$perSourceLimit,true,$currentCursor);break;case 'semantic':$items=semanticscholar($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'arxiv':$items=arxiv($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'openaire':$items=openaire($q,$from,$to,$starts[$name],$perSourceLimit,$currentCursor);break;case 'doaj':$items=doaj_search($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'core':$items=core_search($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'datacite':$items=datacite_search($q,$from,$to,$starts[$name],$perSourceLimit,$currentCursor);break;case 'zenodo':$items=zenodo_search($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'plos':$items=plos_search($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'biorxiv':$items=biorxiv_search($q,$from,$to,$starts[$name],$perSourceLimit,'biorxiv');break;case 'medrxiv':$items=biorxiv_search($q,$from,$to,$starts[$name],$perSourceLimit,'medrxiv');break;case 'eric':$items=eric_search($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'dblp':$items=dblp_search($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'inspire':$items=inspire_hep_search($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'osti':$items=osti_search($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'pubag':$items=pubag_search($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'nasaads':$items=nasa_ads_search($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'ieee':$items=ieee_xplore_search($q,$from,$to,$starts[$name],$perSourceLimit);break;case 'springer':$items=springer_nature_search($q,$from,$to,$starts[$name],$perSourceLimit);break;default:throw new RuntimeException('Unsupported source.');}
        if($name==='MDPI')foreach($items as &$item)$item['source']='MDPI';unset($item);
        $groups[$name]=$items;$counts[]=['name'=>$name==='MDPI'?'MDPI via Crossref':$name,'count'=>count($items)];$consumed=(int)($SOURCE_CONSUMED[$name]??count($items));$nextOffsets[$name]=$starts[$name]+$consumed;$reported=array_key_exists($name,$SOURCE_TOTALS)?(int)$SOURCE_TOTALS[$name]:null;$nextCursor=(string)($SOURCE_NEXT_CURSORS[$name]??'');if($nextCursor!==''&&$nextCursor!==$currentCursor&&$nextCursor!=='*')$nextCursors[$name]=$nextCursor;$more=!empty($nextCursors[$name])?true:(($reported!==null&&$reported>$nextOffsets[$name])||($reported===null&&$consumed>0&&$consumed>=$perSourceLimit));if($consumed===0&&empty($nextCursors[$name]))$more=false;if($name==='OpenAlex'&&!getenv('OPENALEX_API_KEY')&&$nextOffsets[$name]>=10000&&$reported!==null&&$reported>10000){$more=false;$notices[]='OpenAlex reached its 10,000-record keyless paging limit. Configure OPENALEX_API_KEY for cursor paging.';}$sourceHasMore[$name]=$more;$sourceAudit[$name]=['reportedTotal'=>$reported,'rawReceived'=>$consumed,'parsedRecords'=>count($items),'filteredOrMissingTitle'=>max(0,$consumed-count($items)),'nextOffset'=>$nextOffsets[$name],'hasMore'=>$more];}
      catch(Throwable $e){$groups[$name]=[];$nextOffsets[$name]=$starts[$name];$notices[]="$name: ".$e->getMessage();$counts[]=['name'=>$name,'count'=>0];$retryable=!preg_match('/10,000 results|requires .*key|requires .*token|configure .*key/i',$e->getMessage());$sourceHasMore[$name]=$retryable;$sourceAudit[$name]=['reportedTotal'=>$SOURCE_TOTALS[$name]??null,'rawReceived'=>(int)($SOURCE_CONSUMED[$name]??0),'parsedRecords'=>0,'filteredOrMissingTitle'=>0,'nextOffset'=>$starts[$name],'hasMore'=>$retryable,'error'=>$e->getMessage()];}}
    
    $merged=[];foreach($groups as $items)foreach($items as $r){$doi=strtolower(trim((string)($r['doi']??'')));$doi=preg_replace('~^https?://(dx\.)?doi\.org/~i','',$doi);$doi=rtrim($doi,".,; ");$url=(string)($r['url']??'');$key=$doi!==''?'doi:'.$doi:'';if($key===''&&preg_match('~pubmed\.ncbi\.nlm\.nih\.gov/(\d+)~i',$url,$m))$key='pmid:'.$m[1];if($key===''&&preg_match('~europepmc\.org/article/MED/(\d+)~i',$url,$m))$key='pmid:'.$m[1];if($key===''&&preg_match('~(?:pmc/articles/|europepmc\.org/article/PMC/)(PMC\d+)~i',$url,$m))$key='pmcid:'.strtoupper($m[1]);if($key===''&&preg_match('~arxiv\.org/(?:abs|pdf)/([^/?#]+)~i',$url,$m))$key='arxiv:'.strtolower($m[1]);if($key===''&&preg_match('~osti\.gov/biblio/(\d+)~i',$url,$m))$key='osti:'.$m[1];if($key==='')$key='title:'.strtolower(preg_replace('/[^a-z0-9]+/i',' ',trim((string)($r['title']??'')))).'|year:'.($r['year']??'').'|author:'.strtolower(preg_replace('/[^a-z0-9]+/i',' ',trim((string)($r['authors'][0]??''))));if(!isset($merged[$key])){$r['sourceList']=array_values(array_filter(array_map('trim',explode('·',(string)($r['source']??'')))));$r['sourceReferences']=[['source'=>$r['source']??'','doi'=>$r['doi']??'','url'=>$r['url']??'']];$merged[$key]=$r;}else{foreach(array_values(array_filter(array_map('trim',explode('·',(string)($r['source']??''))))) as $source)if(!in_array($source,$merged[$key]['sourceList'],true))$merged[$key]['sourceList'][]=$source;$reference=['source'=>$r['source']??'','doi'=>$r['doi']??'','url'=>$r['url']??''];if(!in_array($reference,$merged[$key]['sourceReferences'],true))$merged[$key]['sourceReferences'][]=$reference;if(!empty($r['authors'])&&prefer_complete_authors($merged[$key]['authors']??[],$r['authors']))$merged[$key]['authors']=$r['authors'];foreach(['email','countries','journal','url','year','doi'] as $f)if(empty($merged[$key][$f])&&!empty($r[$f]))$merged[$key][$f]=$r[$f];}}$records=array_values(array_map(function($r){$r['source']=implode(' · ',$r['sourceList']);unset($r['sourceList']);return $r;},$merged));usort($records,function($a,$b){return ($b['year']??0)<=>($a['year']??0);});$remaining=0;$hasMore=false;foreach($jobs as $name=>$fn){$total=$SOURCE_TOTALS[$name]??null;if($total!==null)$remaining+=max(0,(int)$total-(int)($nextOffsets[$name]??0));if(!empty($sourceHasMore[$name]))$hasMore=true;}
    foreach($records as &$recordData)unset($recordData['countries']);unset($recordData);
    answer(['records'=>$records,'total'=>count($records),'sources'=>$counts,'notices'=>$notices,'offsets'=>$nextOffsets,'cursors'=>$nextCursors,'sourceAudit'=>$sourceAudit,'sourceHasMore'=>$sourceHasMore,'hasMore'=>$hasMore,'remainingEstimate'=>$remaining]);
}
if($endpoint==='email'){enforce_rate_limit('email',600,300);$requestedUrl=(string)($_GET['url']??'');$requestedDoi=(string)($_GET['doi']??'');$authors=json_decode((string)($_GET['authors']??'[]'),true);if(!is_array($authors))$authors=[];$authors=array_slice(array_values(array_filter(array_map(static fn($name)=>is_string($name)?trim(substr($name,0,300)):'',$authors),static fn($name)=>$name!=='')),0,100);if(strlen($requestedUrl)>4096||strlen($requestedDoi)>200)answer(['error'=>'The article address is too long.'],400);try{$doi=trim($requestedDoi);$doi=preg_replace('~^https?://(?:dx\.)?doi\.org/~i','',$doi);answer(article_email($requestedUrl,$doi,$authors));}catch(Throwable $e){$message=$e->getMessage();$status=preg_match('/timed? out|could not resolve|could not connect|could not retrieve|connection.*failed|cURL error|HTTP (?:408|425|429|5[0-9]{2})/i',$message)?503:400;answer(['error'=>$message],$status);}}
answer(['error'=>'Unknown API endpoint.'],404);

