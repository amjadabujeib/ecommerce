<?php

namespace Tests\Unit\Observability;

use App\Support\Observability\HttpMetrics;
use App\Support\Observability\SafeLogFields;
use DateTimeImmutable;
use Monolog\Formatter\JsonFormatter;
use Monolog\Level;
use Monolog\LogRecord;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class TelemetryTest extends TestCase
{
    public function test_metrics_are_cumulative_and_expose_only_bounded_labels(): void
    {
        $path = sys_get_temp_dir().'/novacart-test-'.bin2hex(random_bytes(8));
        $metrics = new HttpMetrics($path);

        try {
            $metrics->observe(201, 0.02);
            $metrics->observe(503, 0.07);
            $result = (new HttpMetrics($path))->exposition();
            self::assertStringContainsString('novacart_http_requests_total{status_class="2xx"} 1', $result);
            self::assertStringContainsString('novacart_http_requests_total{status_class="5xx"} 1', $result);
            self::assertStringContainsString('novacart_http_request_duration_seconds_bucket{le="0.025"} 1', $result);
            self::assertStringContainsString('novacart_http_request_duration_seconds_bucket{le="0.1"} 2', $result);
            self::assertStringContainsString('novacart_http_request_duration_seconds_bucket{le="+Inf"} 2', $result);
        } finally {
            unlink($path);
            unlink($path.'.lock');
        }
    }

    public function test_unlisted_messages_and_fields_survive_while_credentials_are_redacted(): void
    {
        $input = new LogRecord(
            new DateTimeImmutable, 'observability', Level::Error, 'New diagnostic token=message-marker retrying',
            [
                'status' => 503, 'route' => 'team.report', 'password' => 'password-marker',
                'details' => ['next_step' => 'retry', 'clientSecret' => 'nested-marker'],
                'headers' => ['Content-Type' => 'application/json', 'X-API-Key' => 'api-key-marker'],
                'exception' => new RuntimeException('exception-marker'),
            ],
            ['region' => 'local', 'request_body' => 'body-marker', 'metadata' => ['refreshToken' => 'extra-marker']],
        );
        $output = (new SafeLogFields)($input);

        self::assertSame('New diagnostic token=[REDACTED] retrying', $output->message);
        self::assertSame([
            'status' => 503, 'route' => 'team.report', 'password' => '[REDACTED]',
            'details' => ['next_step' => 'retry', 'clientSecret' => '[REDACTED]'],
            'headers' => ['Content-Type' => 'application/json', 'X-API-Key' => '[REDACTED]'],
            'exception_type' => RuntimeException::class,
        ], $output->context);
        self::assertSame([
            'region' => 'local', 'request_body' => '[REDACTED]', 'metadata' => ['refreshToken' => '[REDACTED]'],
        ], $output->extra);
        self::assertStringNotContainsString('-marker', (new JsonFormatter)->format($output));
    }

    public function test_exception_messages_and_credentials_embedded_in_strings_are_redacted(): void
    {
        $exception = new RuntimeException('unclassified raw exception text');
        $input = new LogRecord(
            new DateTimeImmutable, 'observability', Level::Error, $exception->getMessage(),
            [
                'exception' => $exception,
                'diagnostic' => 'Authorization: Bearer bearer-marker',
                'endpoint' => 'https://user:uri-marker@example.test/health?api_key=query-marker&page=2',
                'config' => '{"appKey":"json-marker with spaces","timeout":8}',
            ],
        );
        $output = (new SafeLogFields)($input);

        self::assertSame(RuntimeException::class, $output->message);
        self::assertSame('Authorization: [REDACTED]', $output->context['diagnostic']);
        self::assertSame('https://[REDACTED]@example.test/health?api_key=[REDACTED]&page=2', $output->context['endpoint']);
        self::assertStringNotContainsString('json-marker', $output->context['config']);
        self::assertStringContainsString('"timeout":8', $output->context['config']);
        self::assertStringNotContainsString('-marker', (new JsonFormatter)->format($output));
    }

    public function test_metrics_skip_a_busy_lock_and_collect_again_after_release(): void
    {
        $path = sys_get_temp_dir().'/novacart-test-'.bin2hex(random_bytes(8));
        $metrics = new HttpMetrics($path);
        $owner = new Process([PHP_BINARY, '-r', <<<'PHP'
            $lock = fopen($argv[1], 'c');
            flock($lock, LOCK_EX);
            echo "locked\n";
            sleep(2);
            PHP, $path.'.lock'], timeout: 5);

        try {
            $owner->start();
            self::assertTrue($owner->waitUntil(static fn ($type, $output) => str_contains($output, 'locked')));
            self::assertFalse($metrics->observe(201, 0.02));
            self::assertStringContainsString('novacart_http_request_duration_seconds_count 0', $metrics->exposition());
            $owner->stop(0);
            self::assertTrue($metrics->observe(201, 0.02));
            self::assertStringContainsString('novacart_http_request_duration_seconds_count 1', $metrics->exposition());
        } finally {
            $owner->stop(0);
            if (is_file($path)) {
                unlink($path);
            }
            unlink($path.'.lock');
        }
    }

    public function test_worker_failures_keep_a_normalized_handler_class_and_generations(): void
    {
        $filter = new SafeLogFields;
        $input = new LogRecord(
            new DateTimeImmutable, 'observability', Level::Warning, 'Notification consumer reconnecting.',
            ['path' => 'mail', 'error_type' => RuntimeException::class, 'reason' => 'dsn=secret'],
        );
        self::assertSame([
            'path' => 'mail', 'error_type' => RuntimeException::class, 'reason' => 'dsn=[REDACTED]', 'handler' => 'mail',
        ], $filter($input)->context);

        $transfer = $input->with(message: 'worker.transferred', context: [
            'handler' => 'realtime', 'error_type' => RuntimeException::class,
            'source_generation' => 0, 'generation' => 1,
        ]);
        self::assertSame([
            'handler' => 'realtime', 'error_type' => RuntimeException::class,
            'source_generation' => 0, 'generation' => 1,
        ], $filter($transfer)->context);
    }
}
