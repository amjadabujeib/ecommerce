<?php

namespace App\Support\Observability;

use Monolog\LogRecord;
use Monolog\Processor\ProcessorInterface;
use Throwable;

final class SafeLogFields implements ProcessorInterface
{
    private const REDACTED = '[REDACTED]';

    private const SENSITIVE_SUFFIX = '(?:password(?:[-_]?confirmation)?|passwd|passphrase|secret(?:[-_]?key)?|token'
        .'|(?:api|app|private|signing|access|client)[-_]?key|authorization|cookie|credentials?'
        .'|session[-_]?id|dsn|body|query[-_]?string|bindings|sql)';

    public function __invoke(LogRecord $record): LogRecord
    {
        $context = $record->context;
        $message = $record->message;
        $exception = $context['exception'] ?? null;

        if ($exception instanceof Throwable) {
            if ($message === $exception->getMessage()) {
                $message = $exception::class;
            }
            unset($context['exception']);
            $context['exception_type'] = $exception::class;
        }
        // Older worker warnings put the handler name in "path".
        if (! isset($context['handler']) && in_array($context['path'] ?? null, ['mail', 'realtime'], true)) {
            $context['handler'] = $context['path'];
        }

        return $record->with(
            message: $this->redactText($message),
            context: $this->redactFields($context),
            extra: $this->redactFields($record->extra),
        );
    }

    private function redactFields(array $input, int $depth = 0): array
    {
        foreach ($input as $key => $value) {
            $name = preg_replace('/([a-z0-9])([A-Z])/', '$1_$2', (string) $key);
            $name = strtolower(str_replace(['-', '.'], '_', $name));
            $input[$key] = match (true) {
                preg_match('~(?:^|_)'.self::SENSITIVE_SUFFIX.'$~iD', $name) === 1 => self::REDACTED,
                is_array($value) => $depth < 9 ? $this->redactFields($value, $depth + 1) : self::REDACTED,
                is_string($value) => $this->redactText($value),
                is_object($value) => $value::class,
                is_resource($value) => get_resource_type($value),
                default => $value,
            };
        }

        return $input;
    }

    private function redactText(string $text): string
    {
        $assignment = <<<'REGEX'
            ~(?<![\w-])(["']?[\w.-]*%s["']?\s*[:=]\s*)
            (?:\[REDACTED\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer|Basic)\s+\[REDACTED\]|[^\s&,;}\]]+)~ix
            REGEX;

        return preg_replace([
            '~-----BEGIN [^-]*PRIVATE KEY-----.*?-----END [^-]*PRIVATE KEY-----~s',
            '~\b(Bearer|Basic)[ \t]+[A-Za-z0-9._\~+\/=-]+~i',
            '~\beyJ[\w-]+\.[\w-]+\.[\w-]+~',
            '~(\b[a-z][a-z0-9+.-]*://)[^/\s\'"<>?#]+@~i',
            '~^([ \t]*(?:Cookie|Set-Cookie|Authorization|Proxy-Authorization)[ \t]*:)[^\r\n]*~im',
            sprintf($assignment, self::SENSITIVE_SUFFIX),
        ], [
            self::REDACTED,
            '$1 '.self::REDACTED,
            self::REDACTED,
            '$1'.self::REDACTED.'@',
            '$1 '.self::REDACTED,
            '$1'.self::REDACTED,
        ], $text) ?? self::REDACTED;
    }
}
