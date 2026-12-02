<?php

use App\Support\Observability\HttpMetrics;

if (($_SERVER['NOVACART_INTERNAL_SCRAPE'] ?? '') !== '1' || getenv('OBSERVABILITY_ENABLED') !== 'true') {
    http_response_code(404);
    exit;
}

require dirname(__DIR__, 2).'/vendor/autoload.php';

header('Content-Type: text/plain; version=0.0.4; charset=utf-8');
try {
    echo (new HttpMetrics)->exposition();
} catch (Throwable) {
    http_response_code(503);
}
