<?php

namespace App\Support\Observability;

use Illuminate\Support\Facades\Context;

final class Correlation
{
    public const HEADER = 'X-Correlation-ID';

    public const METADATA = 'x-correlation-id';

    private const KEY = 'novacart.correlation_id';

    public static function valid(mixed $value): bool
    {
        return is_string($value) && preg_match('/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/D', $value) === 1;
    }

    public static function current(): ?string
    {
        return Context::getHidden(self::KEY);
    }

    public static function within(?string $id, callable $work): mixed
    {
        return Context::scope($work, hidden: [self::KEY => $id]);
    }
}
