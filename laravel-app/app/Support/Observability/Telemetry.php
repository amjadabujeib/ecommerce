<?php

namespace App\Support\Observability;

use Illuminate\Support\Facades\Log;
use Throwable;

final class Telemetry
{
    public static function enabled(): bool
    {
        return (bool) config('observability.enabled');
    }

    public static function record(string $event, array $fields, ?string $correlationId = null): void
    {
        if (! self::enabled()) {
            return;
        }

        try {
            Log::channel('observability')->info($event, [
                'correlation_id' => $correlationId ?? Correlation::current(),
                'instance' => config('app.instance'),
            ] + $fields);
        } catch (Throwable) {
            // Diagnostics cannot change the success or failure of domain work.
        }
    }
}
