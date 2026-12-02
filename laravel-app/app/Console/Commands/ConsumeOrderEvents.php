<?php

namespace App\Console\Commands;

use App\Modules\Notifications\Services\DeliveryLedger;
use App\Modules\Notifications\Services\OrderEventDelivery;
use App\Support\Messaging\EventEnvelope;
use App\Support\Messaging\RabbitBroker;
use App\Support\Observability\Telemetry;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\Log;
use InvalidArgumentException;
use JsonException;
use PhpAmqpLib\Message\AMQPMessage;
use Throwable;

final class ConsumeOrderEvents extends Command
{
    protected $signature = 'messaging:consume {path : mail or realtime} {--once : Wait briefly for one delivery and exit}';

    protected $description = 'Consume order notifications with manual acknowledgements and bounded retries';

    public function handle(RabbitBroker $broker, DeliveryLedger $ledger, OrderEventDelivery $delivery): int
    {
        $path = $this->argument('path');
        if (! config('messaging.enabled') || ! in_array($path, ['mail', 'realtime'], true)) {
            $this->error('Enable messaging and choose mail or realtime.');

            return self::FAILURE;
        }
        $backoff = 1;
        do {
            try {
                $worker = config('app.instance') ?: gethostname();
                $broker->consume($path, function (AMQPMessage $message, int $generation) use ($broker, $ledger, $delivery, $path, $worker): void {
                    try {
                        $event = json_decode($message->getBody(), true, 512, JSON_THROW_ON_ERROR);
                        if (! is_array($event) || $generation < 0) {
                            throw new InvalidArgumentException('Invalid message envelope.');
                        }
                        EventEnvelope::validate($event);
                    } catch (JsonException|InvalidArgumentException $error) {
                        $broker->publishToQueue(['quarantined_body_base64' => base64_encode($message->getBody())], RabbitBroker::queue($path).'.dlq', 0, ['failure_type' => get_class($error)]);
                        $message->ack();
                        Log::warning('Malformed order event quarantined.', ['path' => $path, 'error_type' => get_class($error)]);

                        return;
                    }
                    $id = $event['correlation_id'] ?? strtolower($event['event_id']);
                    $fields = [
                        'event_id' => $event['event_id'],
                        'order_id' => $event['order_id'],
                        'handler' => $path,
                        'generation' => $generation,
                    ];
                    $stage = 'deliver';
                    try {
                        $plan = $ledger->deliver($event, $path, $generation, fn () => $delivery->{$path}($event));
                        if ($plan['action'] === 'defer') {
                            // Keep surviving workers available while the old lease expires.
                            $stage = 'publish_lease';
                            $broker->publishToQueue($event, RabbitBroker::queue($path).'.lease', $generation);
                        } elseif ($plan['action'] !== 'ack') {
                            $stage = 'publish_transfer';
                            $destination = RabbitBroker::queue($path).($plan['action'] === 'dlq' ? '.dlq' : '.retry.'.$plan['delay']);
                            $broker->publishToQueue($event, $destination, $plan['generation'], ['failure_type' => $plan['error_type'], 'failure_history' => json_encode($plan['failure_history'], JSON_THROW_ON_ERROR)]);
                            $stage = 'record_transfer';
                            $ledger->transferred($event, $path, $generation, $plan);
                            Telemetry::record('worker.transferred', [
                                'state' => $plan['action'],
                                'error_type' => $plan['error_type'],
                                'source_generation' => $generation,
                                'generation' => $plan['generation'],
                            ] + $fields, $id);
                            Log::warning('Order delivery transferred.', ['worker' => $worker, 'event_id' => $event['event_id'], 'path' => $path, 'state' => $plan['action'], 'generation' => $plan['generation'], 'error_type' => $plan['error_type']]);
                        }

                        $stage = 'acknowledge';
                        $message->ack();
                    } catch (Throwable $error) {
                        Telemetry::record('worker.failed', ['stage' => $stage, 'error_type' => get_class($error)] + $fields, $id);
                        throw $error;
                    }
                    if ($plan['action'] === 'defer') {
                        Telemetry::record('worker.deferred', $fields, $id);
                    } elseif ($plan['processed'] ?? false) {
                        Telemetry::record('worker.processed', $fields, $id);
                        Log::info('Order event processed.', [
                            'worker' => $worker,
                            'path' => $path,
                            'event_id' => $event['event_id'],
                            'order_id' => $event['order_id'],
                        ]);
                    }
                }, (bool) $this->option('once'));
                $backoff = 1;
            } catch (Throwable $error) {
                // Socket closure requeues the unacknowledged source on transfer uncertainty.
                $broker->close();
                Log::warning('Notification consumer reconnecting.', ['path' => $path, 'error_type' => get_class($error)]);
                if ($this->option('once')) {
                    $this->error('Consumer failed: '.get_class($error));

                    return self::FAILURE;
                }
                sleep($backoff);
                $backoff = min(8, $backoff * 2);
            } finally {
                $broker->close();
            }
        } while (! $this->option('once'));

        return self::SUCCESS;
    }
}
