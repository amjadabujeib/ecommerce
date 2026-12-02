<?php

namespace App\Support\Observability;

use RuntimeException;

final class HttpMetrics
{
    private const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

    private const CLASSES = ['2xx', '3xx', '4xx', '5xx'];

    public function __construct(private readonly string $path = '/tmp/novacart-http-metrics.json') {}

    public function observe(int $status, float $seconds): bool
    {
        $lock = fopen($this->path.'.lock', 'c');
        if ($lock === false) {
            throw new RuntimeException('Cannot open metrics lock.');
        }

        try {
            if (! flock($lock, LOCK_EX | LOCK_NB, $wouldBlock)) {
                if ($wouldBlock) {
                    return false;
                }
                throw new RuntimeException('Cannot lock metrics.');
            }
            $data = $this->snapshot();
            $class = intdiv($status, 100).'xx';
            if (in_array($class, self::CLASSES, true)) {
                $data['requests'][$class]++;
            }
            $data['count']++;
            $data['sum'] += $seconds;
            foreach (self::BUCKETS as $index => $bound) {
                if ($seconds <= $bound) {
                    $data['buckets'][$index]++;
                }
            }

            // The scrape reads either the previous snapshot or the complete new one.
            $next = $this->path.'.next';
            $snapshot = json_encode($data, JSON_THROW_ON_ERROR);
            if (file_put_contents($next, $snapshot) !== strlen($snapshot) || ! rename($next, $this->path)) {
                throw new RuntimeException('Cannot publish metrics snapshot.');
            }

            return true;
        } finally {
            fclose($lock);
        }
    }

    public function exposition(): string
    {
        $data = $this->snapshot();
        $lines = [
            '# HELP novacart_http_requests_total HTTP responses handled by this core replica.',
            '# TYPE novacart_http_requests_total counter',
        ];
        foreach ($data['requests'] as $class => $count) {
            $lines[] = 'novacart_http_requests_total{status_class="'.$class.'"} '.$count;
        }
        $lines[] = '# HELP novacart_http_request_duration_seconds Core request handling duration.';
        $lines[] = '# TYPE novacart_http_request_duration_seconds histogram';
        foreach (self::BUCKETS as $index => $bound) {
            $lines[] = 'novacart_http_request_duration_seconds_bucket{le="'.$bound.'"} '.$data['buckets'][$index];
        }
        $lines[] = 'novacart_http_request_duration_seconds_bucket{le="+Inf"} '.$data['count'];
        $lines[] = 'novacart_http_request_duration_seconds_sum '.json_encode($data['sum'], JSON_THROW_ON_ERROR);
        $lines[] = 'novacart_http_request_duration_seconds_count '.$data['count'];

        return implode("\n", $lines)."\n";
    }

    private function snapshot(): array
    {
        clearstatcache(true, $this->path);
        if (! is_file($this->path)) {
            return [
                'requests' => array_fill_keys(self::CLASSES, 0),
                'count' => 0,
                'sum' => 0,
                'buckets' => array_fill(0, count(self::BUCKETS), 0),
            ];
        }

        $snapshot = file_get_contents($this->path);
        if ($snapshot === false) {
            throw new RuntimeException('Cannot read metrics snapshot.');
        }

        return json_decode($snapshot, true, flags: JSON_THROW_ON_ERROR);
    }
}
