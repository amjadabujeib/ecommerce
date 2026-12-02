const classes = ['1xx', '2xx', '3xx', '4xx', '5xx'];

function countResponse(r) {
    const status = r.variables.status;
    const label = status[0] + 'xx';
    if (classes.indexOf(label) !== -1) {
        ngx.shared.edge_responses.incr(label, 1, 0);
    }
    return status;
}

function expose(r) {
    const counters = classes.map(label =>
        'novacart_edge_http_responses_total{status_class="' + label + '"} ' +
        (ngx.shared.edge_responses.get(label) || 0));
    r.headersOut['Content-Type'] = 'text/plain; version=0.0.4; charset=utf-8';
    const header = [
        '# HELP novacart_edge_http_responses_total Final HTTP responses at the public Nginx listener.',
        '# TYPE novacart_edge_http_responses_total counter',
    ];
    r.return(200, header.concat(counters).join('\n') + '\n');
}

export default { countResponse, expose };
