<?php
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
echo json_encode(array('php' => PHP_VERSION, 'curl' => extension_loaded('curl'), 'json' => extension_loaded('json')));
