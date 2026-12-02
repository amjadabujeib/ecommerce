import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

assert.equal(process.env.DISPOSABLE_CONFIRM, 'requirement-6');
const project = process.env.PROJECT;
assert.match(project, /^novacart-r6-demo-[0-9]+$/);
const engine = process.env.CONTAINER_ENGINE || 'podman';
const run = promisify(execFile);
const cli = (...args) => run(engine, args, { timeout: 45_000, maxBuffer: 8 * 1024 * 1024 });
const { stdout: ids } = await cli('ps', '-q', '--filter', `label=com.docker.compose.project=${project}`);
assert.ok(ids.trim(), 'Expected a running disposable project.');
const { stdout: inspected } = await cli('inspect', ...ids.trim().split(/\s+/));
const services = Object.fromEntries(JSON.parse(inspected).map(row => [row.Config.Labels['com.docker.compose.service'], row]));
const mail = ['mail-worker', 'mail-worker-2', 'mail-worker-3'];
for (const worker of mail) {
    const settings = services[worker].Config.Env;
    assert.ok(settings.includes('MAIL_HOST=smtp') && settings.includes('MAIL_RECIPIENT_ALLOWLIST=controlled@example.test'));
}
function loopback(service, internalPort) {
    const mappings = services[service].NetworkSettings.Ports[`${internalPort}/tcp`];
    assert.equal(mappings?.length, 1, `Expected a single published port for ${service}`);
    assert.equal(mappings[0].HostIp, '127.0.0.1');
    return `http://127.0.0.1:${mappings[0].HostPort}`;
}
const store = loopback('web', 80);
const prometheus = loopback('prometheus', 9090);
const grafana = loopback('grafana', 3000);
assert.ok(!services.web.NetworkSettings.Ports['9110/tcp']?.length, 'Scrape port must stay private.');
assert.ok(!services.rabbitmq.NetworkSettings.Ports['15692/tcp']?.length, 'RabbitMQ scrape port must stay private.');
const grafanaAuth = { Authorization: 'Basic ' + Buffer.from(`admin:${process.env.GRAFANA_ADMIN_PASSWORD}`).toString('base64') };
const readJson = async (url, headers) => {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(6000), redirect: 'error' });
    if (!response.ok) return null;
    return response.json();
};

async function waitFor(message, probe, ms = 65_000) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
        const value = await probe();
        if (value) return value;
        await sleep(500);
    }
    throw new Error(message);
}
async function query(expression, viaGrafana = false) {
    const endpoint = viaGrafana ? `${grafana}/api/datasources/proxy/uid/novacart-prometheus` : prometheus;
    const data = await readJson(`${endpoint}/api/v1/query?${new URLSearchParams({ query: expression })}`, viaGrafana ? grafanaAuth : {});
    assert.equal(data?.status, 'success', `Prometheus query failed: ${expression}`);
    return data.data.result;
}
const scalar = async expression => Number((await query(expression))[0]?.value?.[1] ?? NaN);
const alert = name => scalar(`ALERTS{alertname="${name}",alertstate="firing"}`);
const backlog = 'rabbitmq_detailed_queue_messages_ready{queue="novacart.mail.v1"}';

async function api(method, path, { token, body, status = 200, headers = {} } = {}) {
    const response = await fetch(`${store}/api/v1${path}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { Accept: 'application/json', 'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, `${method} ${path.split('?')[0]} (${data.code ?? 'unexpected response'}, fields: ${Object.keys(data.errors ?? {}).join(', ')})`);
    return { data, id: response.headers.get('x-correlation-id') };
}
async function whileStopped(names, work) {
    try {
        await cli('stop', '--time', '3', ...names.map(name => services[name].Id));
        await work();
    } finally {
        for (const name of names) {
            const id = services[name].Id;
            if ((await cli('inspect', '--format', '{{.State.Running}}', id)).stdout.trim() !== 'true') await cli('start', id);
        }
    }
}
async function pause(message) {
    if (process.env.R6_PAUSE !== '1') return;
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        await terminal.question(`${message} Press Enter to continue. `);
    } finally {
        terminal.close();
    }
}

async function logRecords(names, markers) {
    const streams = await Promise.all(names.map(async name => {
        const { stdout, stderr } = await cli('logs', services[name].Id);
        return (stdout + '\n' + stderr).split('\n').map(line => ({ name, line }));
    }));
    return streams.flat().flatMap(({ name, line }) => {
        for (const marker of markers) {
            if (marker && line.includes(marker)) assert.fail(`A credential marker appeared in ${name} logs.`);
        }
        try {
            return [{ name, ...JSON.parse(line) }];
        } catch {
            return [];
        }
    });
}

const dashboard = await waitFor('Grafana dashboard did not provision.', async () =>
    readJson(`${grafana}/api/dashboards/uid/novacart-overview`, grafanaAuth).catch(() => null));
assert.equal(dashboard.dashboard.panels.length, 6);
await waitFor('Prometheus did not reach all replicas, the Nginx edge, and RabbitMQ.', async () =>
    (await scalar('sum(up{job=~"novacart-core|novacart-edge|rabbitmq"})').catch(() => 0)) === 5);
assert.ok((await fetch(`${store}/metrics`, { signal: AbortSignal.timeout(5000) })).status >= 400, 'Public site exposes metrics.');
console.log(`Grafana dashboard ${grafana}/d/novacart-overview and Prometheus ${prometheus}/alerts`);
await pause('Open the Grafana dashboard now.');

const k6 = fileURLToPath(new URL('./requirement-5.k6.js', import.meta.url));
const load = spawn(process.env.K6_BIN || 'k6',
    ['run', '--quiet', '--no-usage-report', '--no-color', '-e', `R5_URL=${store}`, '-e', 'R5_PHASE=monitoring', k6],
    { stdio: 'inherit' });
const loaded = new Promise((resolve, reject) => {
    load.once('error', reject);
    load.once('exit', code => code === 0 ? resolve() : reject(new Error(`k6 exited ${code}`)));
});
loaded.catch(() => {});
try {
    const split = await waitFor('Grafana did not receive traffic metrics on every replica.', async () => {
        const requests = await query(dashboard.dashboard.panels[0].targets[0].expr, true);
        return requests.length === 3 && requests.every(row => Number(row.value[1]) > 0) && requests;
    });
    const p95 = await query('histogram_quantile(0.95,sum by (le,replica)(rate(novacart_http_request_duration_seconds_bucket[1m])))', true);
    assert.ok(p95.length === 3 && p95.every(row => Number(row.value[1]) > 0));
    console.log('Grafana returned nonzero request counts and p95 for', split.map(row => row.metric.replica).sort().join(', '));
} finally {
    await loaded;
}
assert.ok(await scalar('sum(novacart_edge_http_responses_total)') > 0,
    'Nginx did not record public responses. Use the Requirement 6 web image.');

const admin = (await api('POST', '/login', { body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD } })).data.token;
const password = 'R6DisposablePasswordMarker123!';
const buyer = (await api('POST', '/register', { status: 201, body: {
    username: 'r6disposable', email: 'controlled@example.test', password, password_confirmation: password,
} })).data.token;
const category = (await api('POST', '/admin/categories', { token: admin, status: 201, body: { name: 'R6 fixture' } })).data.data;
const product = (await api('POST', '/admin/products', { token: admin, status: 201, body: {
    title: 'R6 fixture', description: 'Disposable observability order', price: '10.00', stock_quantity: 30, category_id: category.id,
} })).data.data;
async function addToCart() {
    await api('POST', `/cart/${product.id}`, { token: buyer, body: { quantity: 1 } });
}
async function order(headers) {
    await addToCart();
    return api('POST', '/orders', { token: buyer, status: 201, headers });
}

const headerMarker = 'r6-injected-correlation-secret';
const queryMarker = 'r6-query-token-secret';
const authMarker = 'r6-invalid-bearer-secret';
const trace = await order({ 'X-Correlation-ID': headerMarker });
assert.match(trace.id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
await api('GET', `/me?token=${queryMarker}`, { token: authMarker, status: 401 });
const names = ['app', 'app-2', 'app-3', 'event-relay', 'realtime-worker', ...mail, 'inventory', 'web', 'rabbitmq'];
const markers = [admin, buyer, password, headerMarker, queryMarker, authMarker, process.env.ADMIN_PASSWORD, process.env.RABBITMQ_PASSWORD, process.env.REVERB_APP_SECRET, process.env.GRAFANA_ADMIN_PASSWORD];
const events = await waitFor('The checkout trace did not reach the mail worker.', async () => {
    const records = (await logRecords(names, markers)).filter(row => (row.context?.correlation_id ?? row.correlation_id) === trace.id);
    const wanted = [
        row => row.message === 'http.request' && row.context.status === 201,
        row => row.message === 'inventory.rpc' && row.context.method === 'Reserve' && row.context.grpc_status === 0,
        row => row.event === 'inventory.request' && row.method === 'Reserve' && row.grpc_status === 0,
        row => row.message === 'rabbitmq.published' && row.context.order_id === trace.data.data.id,
        row => row.message === 'worker.processed' && row.context.handler === 'mail' && row.context.order_id === trace.data.data.id,
    ];
    const matched = wanted.map(test => records.find(test));
    if (matched.some(entry => !entry)) return;
    assert.equal(matched[3].context.event_id, matched[4].context.event_id);
    return matched;
});
console.log(`Checkout ${trace.id}:`, events.map(row => `${row.name}/${row.message ?? row.event}`).join(' → '));

const smtp = services.smtp.Id;
await cli('exec', smtp, 'touch', '/tmp/fail');
let retry;
let transfer;
try {
    const retryQueue = 'novacart.mail.v1.retry.5';
    const brokerAuth = { Authorization: 'Basic ' + Buffer.from(`novacart:${process.env.RABBITMQ_PASSWORD}`).toString('base64') };
    const queue = await readJson(`${loopback('rabbitmq', 15672)}/api/queues/novacart/${retryQueue}`, brokerAuth);
    assert.equal(queue?.messages, 0, 'Expected an empty retry queue in the disposable broker.');
    await cli('exec', services.rabbitmq.Id, 'rabbitmqctl', '-q', 'delete_queue', '--vhost', 'novacart', retryQueue);
    let failed;
    try {
        retry = await order();
        failed = await waitFor('The rejected RabbitMQ handoff did not produce a correlated failure.', async () =>
            (await logRecords(mail, markers)).find(row => row.message === 'worker.failed' &&
                row.context.correlation_id === retry.id && row.context.stage === 'publish_transfer'));
        assert.equal(failed.context.order_id, retry.data.data.id);
        assert.equal(failed.context.handler, 'mail');
        assert.equal(failed.context.generation, 0);
        assert.equal(failed.context.error_type, 'RuntimeException');
    } finally {
        await cli('exec', services.app.Id, 'php', 'artisan', 'messaging:setup');
    }

    transfer = await waitFor('The SMTP failure did not produce a correlated retry log.', async () =>
        (await logRecords(mail, markers)).find(row =>
            row.message === 'worker.transferred' && row.context.correlation_id === retry.id));
    assert.equal(transfer.context.event_id, failed.context.event_id);
    assert.equal(transfer.context.handler, 'mail');
    assert.equal(transfer.context.state, 'retry');
    assert.match(transfer.context.error_type, /^Symfony\\Component\\Mailer\\Exception\\[A-Za-z]+$/);
    assert.equal(transfer.context.source_generation, 0);
    assert.equal(transfer.context.generation, 1);
} finally {
    await cli('exec', smtp, 'rm', '-f', '/tmp/fail');
}
await waitFor('The worker did not complete the matching retry generation.', async () =>
    (await logRecords(mail, markers)).some(row =>
        row.message === 'worker.processed' && row.context.correlation_id === retry.id &&
        row.context.event_id === transfer.context.event_id && row.context.generation === 1));
console.log('Rejected RabbitMQ handoff and SMTP retry kept the same event and correlation IDs through successful generation 1.');

await whileStopped(mail, async () => {
    for (let i = 0; i < 4; i++) await order();
    await waitFor('RabbitMQ backlog alert did not fire.', async () => await alert('NovaCartQueueBacklog') === 1);
    assert.ok(await scalar(backlog) >= 3);
    console.log('NovaCartQueueBacklog firing after the mail workers stopped.');
    await pause('Inspect the queue and firing alert in Grafana.');
});
await waitFor('Mail queue did not drain.', async () => await scalar(backlog) === 0);

const edgeErrors = 'novacart_edge_http_responses_total{status_class="5xx"}';
const initialEdgeErrors = await scalar(edgeErrors);
const replicas = ['app', 'app-2', 'app-3'];
await whileStopped(replicas, async () => {
    let gatewayFailures = 0;
    await waitFor('Gateway failures did not trigger the client-facing 5xx alert.', async () => {
        const response = await fetch(`${store}/api/v1/`, { signal: AbortSignal.timeout(10_000) });
        assert.ok([502, 504].includes(response.status), `Expected a gateway failure, received HTTP ${response.status}.`);
        await response.arrayBuffer();
        gatewayFailures++;
        await sleep(1100);
        return await alert('NovaCartHighServerErrorRate') === 1;
    }, 75_000);
    await waitFor('The edge counter did not include every gateway response.', async () =>
        (await scalar(edgeErrors)) - initialEdgeErrors === gatewayFailures);
    assert.equal(await scalar('sum(up{job="novacart-core"})'), 0);
    assert.equal(await scalar('up{job="novacart-edge"}'), 1);
    const errors = await query(dashboard.dashboard.panels[2].targets[0].expr, true);
    assert.ok(errors.some(row => Number(row.value[1]) > 0));
    console.log(`NovaCartHighServerErrorRate firing with PHP-FPM stopped and Nginx serving ${gatewayFailures} gateway failures. Grafana sees the 5xx responses.`);
    await pause('Inspect the gateway errors and firing alert in Grafana.');
});
await waitFor('The PHP-FPM replica scrape targets did not recover.', async () =>
    await scalar('sum(up{job="novacart-core"})') === 3);
const restored = new Set();
await waitFor('Nginx did not resume serving reads from all three PHP-FPM replicas.', async () => {
    for (let i = 0; i < replicas.length; i++) {
        const response = await fetch(`${store}/`, { signal: AbortSignal.timeout(6000), redirect: 'error' }).catch(() => null);
        if (!response) continue;
        if (response.status === 200) restored.add(response.headers.get('x-served-by'));
        await response.arrayBuffer();
    }
    return ['app-1', 'app-2', 'app-3'].every(replica => restored.has(replica));
});
await order();
await logRecords(names, markers);
await cli('exec', services.app.Id, 'test', '!', '-e', '/var/www/html/storage/logs/laravel.log');
console.log('Checkout recovered after PHP-FPM restarted. No credential markers appeared in the inspected logs.');
