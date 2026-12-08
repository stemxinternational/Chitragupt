<?php
header('Content-Type: text/plain; charset=utf-8');
$source = file_get_contents(__DIR__ . '/api/index.php');
try {
    token_get_all($source, TOKEN_PARSE);
    echo 'api-php-syntax-ok';
} catch (ParseError $error) {
    http_response_code(500);
    echo 'PHP parse error on line ' . $error->getLine() . ': ' . $error->getMessage();
}
