<?php

namespace App\Http\Middleware;

use App\Support\Observability\Correlation;
use App\Support\Observability\HttpMetrics;
use App\Support\Observability\Telemetry;
use Closure;
use Illuminate\Foundation\Http\Events\RequestHandled;
use Illuminate\Http\Request;
use Illuminate\Support\Str;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

final class ObserveRequest
{
    public function handle(Request $request, Closure $next): Response
    {
        if (! Telemetry::enabled()) {
            return $next($request);
        }

        // Mint our own ID. Public headers and user-supplied values never enter trace logs.
        $id = (string) Str::uuid();
        $request->attributes->set(Correlation::HEADER, $id);
        $request->attributes->set('novacart.started_ns', hrtime(true));

        return Correlation::within($id, fn () => $next($request));
    }

    public function finished(RequestHandled $event): void
    {
        $id = $event->request->attributes->get(Correlation::HEADER);
        if (! Correlation::valid($id)) {
            return;
        }

        $event->response->headers->set(Correlation::HEADER, $id);
        $event->request->attributes->set('novacart.duration_seconds',
            (hrtime(true) - $event->request->attributes->get('novacart.started_ns')) / 1e9);
    }

    public function terminate(Request $request, Response $response): void
    {
        $id = $request->attributes->get(Correlation::HEADER);
        $seconds = $request->attributes->get('novacart.duration_seconds');
        if (! Correlation::valid($id) || $seconds === null) {
            return;
        }

        $status = $response->getStatusCode();
        try {
            if (! (new HttpMetrics)->observe($status, $seconds)) {
                Telemetry::record('http.metrics_unavailable', [], $id);
            }
        } catch (Throwable) {
            Telemetry::record('http.metrics_unavailable', [], $id);
        }

        Telemetry::record('http.request', [
            'route' => $request->route()?->getName() ?? 'unmatched',
            'status' => $status,
            'duration_ms' => (int) round($seconds * 1000),
        ], $id);
    }
}
