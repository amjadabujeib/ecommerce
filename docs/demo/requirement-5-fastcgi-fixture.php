<?php

// Mounted by the disposable demo only. A durable counter stands in for a write
// applied by PHP before the proxy receives any response headers.
$method = $_SERVER['REQUEST_METHOD'];
if (! in_array($method, ['GET', 'PUT', 'DELETE'], true)) {
    http_response_code(405);
    exit;
}
$probe = $_GET['probe'] ?? '';
if (! is_string($probe) || ! preg_match('/^[a-f0-9-]{36}$/D', $probe)) {
    http_response_code(400);
    exit;
}
$path = dirname(__DIR__).'/storage/app/r5-fastcgi-'.$probe;
$counter = fopen($path, 'c+');
flock($counter, LOCK_EX);
$attempts = (int) stream_get_contents($counter);
if (! isset($_GET['count'])) {
    $attempts++;
    rewind($counter);
    ftruncate($counter, 0);
    fwrite($counter, (string) $attempts);
}
fclose($counter);
if ($attempts === 1 && ! isset($_GET['count'])) {
    posix_kill(getmypid(), SIGKILL);
    exit(1);
}

header('Content-Type: application/json');
echo json_encode(['attempts' => $attempts], JSON_THROW_ON_ERROR);
