#!/bin/sh
set -eu
# Use the runtime's own DNS (Docker and Podman use different resolver addresses).
resolvers="$(awk '$1 == "nameserver" && $2 ~ /^[0-9a-fA-F:.]+$/ { if (index($2, ":")) printf "[%s] ", $2; else printf "%s ", $2 }' /etc/resolv.conf)"
if [ -z "$resolvers" ]; then
    echo 'No container DNS resolver found for the PHP upstream.' >&2
    exit 1
fi
cat > /etc/nginx/conf.d/00-novacart-resolver.conf <<CONFIG
resolver ${resolvers} valid=5s ipv6=off;
resolver_timeout 2s;
CONFIG

# Keep the server routes and security headers identical for both topologies.
{
    echo 'upstream php_backend {'
    echo '    zone php_backend 64k;'
    if [ "${NOVACART_SCALE:-0}" = "1" ]; then
        echo '    least_conn;'
        echo '    server app-2:9000 max_fails=1 fail_timeout=10s resolve;'
        echo '    server app-3:9000 max_fails=1 fail_timeout=10s resolve;'
    fi
    echo '    server app:9000 max_fails=1 fail_timeout=10s resolve;'
    echo '}'
} > /etc/nginx/conf.d/01-novacart-upstream.conf
