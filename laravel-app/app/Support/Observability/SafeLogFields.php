<?php

namespace App\Support\Observability;

use Monolog\LogRecord;
use Monolog\Processor\ProcessorInterface;
use Throwable;

final class SafeLogFields implements ProcessorInterface
{
    private const EVENTS = [
        'http.request', 'http.metrics_unavailable', 'inventory.rpc',
        'rabbitmq.published', 'rabbitmq.publication_failed', 'worker.processed',
        'worker.deferred', 'worker.transferred', 'worker.failed',
        'Order event processed.', 'Order delivery transferred.',
        'Malformed order event quarantined.', 'Notification consumer reconnecting.',
    ];

    public function __invoke(LogRecord $record): LogRecord
    {
        $input = $record->context;
        $fields = [];
        foreach (['status', 'grpc_status', 'duration_ms', 'order_id', 'generation', 'source_generation'] as $key) {
            if (is_int($input[$key] ?? null) && $input[$key] >= 0) {
                $fields[$key] = $input[$key];
            }
        }
        foreach (['correlation_id', 'event_id'] as $key) {
            if (Correlation::valid($input[$key] ?? null)) {
                $fields[$key] = $input[$key];
            }
        }
        // Values are constructed by the application, never copied from HTTP input.
        foreach (['instance', 'route'] as $key) {
            if (is_string($input[$key] ?? null) && preg_match('/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/D', $input[$key])) {
                $fields[$key] = $input[$key];
            }
        }
        foreach ([
            'method' => ['GetStock', 'SetStock', 'Reserve', 'Release'],
            'state' => ['retry', 'dlq'],
            'stage' => ['deliver', 'publish_lease', 'publish_transfer', 'record_transfer', 'acknowledge'],
        ] as $key => $allowed) {
            if (in_array($input[$key] ?? null, $allowed, true)) {
                $fields[$key] = $input[$key];
            }
        }
        $handler = $input['handler'] ?? $input['path'] ?? null;
        if (in_array($handler, ['mail', 'realtime'], true)) {
            $fields['handler'] = $handler;
        }
        $errorType = $input['error_type'] ?? null;
        if (is_string($errorType) && is_a($errorType, Throwable::class, true)) {
            $fields['error_type'] = $errorType;
        }
        if (($input['exception'] ?? null) instanceof Throwable) {
            $fields['exception_type'] = get_class($input['exception']);
        }

        return $record->with(
            message: in_array($record->message, self::EVENTS, true) ? $record->message : 'application.log',
            context: $fields,
            extra: [],
        );
    }
}
