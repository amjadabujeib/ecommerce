<?php

namespace App\Providers;

use App\Http\Middleware\ObserveRequest;
use App\Support\Database\RoutedPostgresConnection;
use App\Support\ReadRouter;
use Illuminate\Cache\RateLimiting\Limit;
use Illuminate\Database\Connection;
use Illuminate\Database\PostgresConnection;
use Illuminate\Foundation\Http\Events\RequestHandled;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\ServiceProvider;

class AppServiceProvider extends ServiceProvider
{
    /**
     * Register any application services.
     */
    public function register(): void
    {
        $this->app->scoped(ReadRouter::class);
        Connection::resolverFor('pgsql', function ($pdo, $database, $prefix, $config) {
            $class = ($config['name'] ?? null) === 'pgsql'
                ? RoutedPostgresConnection::class
                : PostgresConnection::class;

            return new $class($pdo, $database, $prefix, $config);
        });
    }

    /**
     * Bootstrap any application services.
     */
    public function boot(): void
    {
        if (config('observability.enabled')) {
            Event::listen(RequestHandled::class, [ObserveRequest::class, 'finished']);
        }

        RateLimiter::for('api', fn (Request $request): Limit => app()->environment('testing') && config('performance.load_testing')
            ? Limit::none()
            : Limit::perMinute(60)
                ->by($request->user()?->getAuthIdentifier() ?? $request->ip()));

        // Sign-in endpoints: limited per account and IP so password guessing is
        // slowed down without locking out everyone behind a shared address.
        RateLimiter::for('auth', function (Request $request): Limit {
            $email = $request->input('email');
            $identity = is_string($email) ? mb_strtolower($email) : 'invalid-email';

            return Limit::perMinute(6)->by($identity.'|'.$request->ip());
        });
    }
}
