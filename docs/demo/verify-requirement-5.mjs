import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const engine = process.env.CONTAINER_ENGINE || 'docker';
const project = process.env.PROJECT || 'novacart-r5-demo';
assert.match(project, /^novacart-r5-demo(?:-[a-z0-9]+)?$/);
assert.equal(process.env.DISPOSABLE_CONFIRM, 'requirement-5', 'Use a fresh Requirement 5 demo project.');
assert.ok(process.env.ADMIN_PASSWORD, 'Set the disposable ADMIN_PASSWORD.');
const exec = promisify(execFile);
const command = (...args) => exec(engine, args, { timeout: 45_000, maxBuffer: 8 * 1024 * 1024 });
const cli = async (...args) => (await command(...args)).stdout.trim();
const ids = (await cli('ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`)).split(/\s+/).filter(Boolean);
assert.ok(ids.length, 'Start the disposable Compose project first.');
const services = Object.fromEntries(JSON.parse(await cli('inspect', ...ids)).map(container =>
    [container.Config.Labels['com.docker.compose.service'], container]));
const workers = ['mail-worker', 'mail-worker-2', 'mail-worker-3'];
const workerLabels = ['mail-worker-1', 'mail-worker-2', 'mail-worker-3'];
const replicas = ['app-1', 'app-2', 'app-3'];
for (const name of ['app', 'app-2', 'app-3', 'web', 'smtp', 'rabbitmq', 'redis', 'db-replica', ...workers]) {
    assert.ok(services[name]?.State.Running, `Expected a running ${name} in the disposable project.`);
}
for (const worker of workers) {
    for (const setting of ['MAIL_MAILER=smtp', 'MAIL_HOST=smtp', 'MAIL_PORT=2525', 'MAIL_RECIPIENT_ALLOWLIST=controlled@example.test']) {
        assert.ok(services[worker].Config.Env.includes(setting), `Missing SMTP fixture setting in ${worker}.`);
    }
}
const bindings = services.web.NetworkSettings.Ports['80/tcp'];
assert.equal(bindings?.length, 1, 'Expected one published web port.');
assert.equal(bindings[0].HostIp, '127.0.0.1', 'Bind the demo web port to loopback.');
const base = `http://127.0.0.1:${bindings[0].HostPort}`;
const container = (name, ...args) => cli('exec', services[name].Id, ...args);
const script = fileURLToPath(new URL('./requirement-5.k6.js', import.meta.url));
const sockets = [];
const dir = await mkdtemp(join(tmpdir(), 'novacart-r5-'));

async function waitFor(description, probe, timeout = 20_000) {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
        const value = await probe();
        if (value) return value;
        await sleep(250);
    }
    throw new Error(description);
}

async function api(method, path, { token, body, status = 200 } = {}) {
    const form = body instanceof FormData;
    const response = await fetch(`${base}/api/v1${path}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { Accept: 'application/json', ...(form ? {} : { 'Content-Type': 'application/json' }),
            ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: form || body === undefined ? body : JSON.stringify(body),
    });
    assert.equal(response.status, status, `${method} ${path}`);
    const data = await response.text();
    return { data: data ? JSON.parse(data) : null, headers: response.headers, replica: response.headers.get('x-served-by') };
}

function k6(phase, points) {
    const args = ['run', '--quiet', '--no-usage-report', '--no-color', '-e', `R5_URL=${base}`, '-e', `R5_PHASE=${phase}`];
    if (points) args.push('--out', `json=${points}`);
    const child = spawn(process.env.K6_BIN || 'k6', [...args, script], { stdio: 'inherit' });
    return new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`k6 ${phase} failed (${signal ?? code}).`)));
    });
}

async function stopThenRestore(service, verify) {
    const id = services[service].Id;
    try {
        await verify(() => cli('stop', '--time', '3', id));
    } finally {
        if (await cli('inspect', '--format', '{{.State.Running}}', id) !== 'true') await cli('start', id);
    }
}

async function readPoints(path) {
    const file = await readFile(path, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
    });
    // The writer can still be writing the final line.
    return file.split('\n').slice(0, -1).map(line => JSON.parse(line))
        .filter(row => row.type === 'Point' && row.metric === 'replica_responses');
}

async function checkFailover(probe) {
    const path = join(dir, 'failover.ndjson');
    const traffic = k6('failover', path);
    let ended = false;
    traffic.then(() => { ended = true; }, () => { ended = true; });
    try {
        await waitFor('k6 never reached all three replicas before the stop.', async () => {
            if (ended) await traffic;
            return new Set((await readPoints(path)).map(row => row.data.tags.replica)).size === 3;
        });
        await stopThenRestore('app-2', async stop => {
            await stop();
            const stoppedAt = Date.now();
            assert.ok(!ended, 'k6 completed before app-2 stopped.');
            await probe();
            await traffic;
            const window = (await readPoints(path)).filter(row => Date.parse(row.data.time) > stoppedAt);
            const split = Object.fromEntries(replicas.map(name => [name, window.filter(row => row.data.tags.replica === name).length]));
            assert.ok(split['app-1'] >= 20 && split['app-3'] >= 20, 'Too few successful requests during the confirmed outage.');
            assert.equal(split['app-2'], 0);
            console.log('While app-2 was stopped:', split);
        });
    } finally {
        await traffic;
    }
    await waitFor('app-2 did not rejoin Nginx.', async () => {
        for (let i = 0; i < 6; i++) {
            const response = await fetch(`${base}/`, { signal: AbortSignal.timeout(5000) });
            await response.arrayBuffer();
            if (response.ok && response.headers.get('x-served-by') === 'app-2') return true;
        }
    }, 30_000);
    await k6('recovered');
}

async function subscribe(token, channel) {
    const { data: config } = await api('GET', '/realtime/config');
    const ws = new WebSocket(base.replace('http:', 'ws:') + `/app/${config.data.key}?protocol=7&client=js&version=8.6.0`,
        { headers: { Origin: base } });
    sockets.push(ws);
    const messages = [];
    ws.addEventListener('message', ({ data }) => messages.push(JSON.parse(data)));
    const event = (name, predicate = () => true) =>
        waitFor(`Missing ${name} on ${channel}.`, () => messages.find(message => message.event === name && predicate(message)));
    const connected = await event('pusher:connection_established');
    const { data: { auth } } = await api('POST', '/realtime/auth', {
        token, body: { socket_id: JSON.parse(connected.data).socket_id, channel_name: channel },
    });
    ws.send(JSON.stringify({ event: 'pusher:subscribe', data: { channel, auth } }));
    await event('pusher_internal:subscription_succeeded');
    return event;
}

async function malformedQuarantine() {
    const table = () => container('app', 'php', 'artisan', 'messaging:dlq', 'mail');
    const deadLetters = async () => Number((await table()).match(/\|\s+novacart\.mail\.v1\.dlq\s+\|\s+(\d+)\s+\|/)?.[1]);
    const prior = await deadLetters();
    assert.ok(Number.isInteger(prior), 'Could not read the initial mail DLQ count.');
    await container('app', 'php', 'artisan', 'tinker', '--execute',
        "app(App\\Support\\Messaging\\RabbitBroker::class)->publishToQueue(['invalid' => true], 'novacart.mail.v1', 0);");
    await waitFor('Malformed envelope never reached the DLQ.', async () => await deadLetters() > prior);
    await sleep(2200);
    assert.equal(await deadLetters(), prior + 1, 'Expected exactly one quarantined copy.');
    console.log('Malformed mail envelope was quarantined once.');
}

async function consumers(expected) {
    await waitFor(`Expected ${expected} mail consumers.`, async () => {
        const table = await container('app', 'php', 'artisan', 'messaging:dlq', 'mail');
        return new RegExp(`\\|\\s+novacart\\.mail\\.v1\\s+\\|\\s+\\d+\\s+\\|\\s+${expected}\\s+\\|`).test(table);
    });
}

async function mailBatch(token, product, activeWorkers) {
    const orders = [];
    for (let i = 0; i < activeWorkers.length * 3; i++) {
        const cart = await api('POST', `/cart/${product}`, { token, body: { quantity: 1 } });
        const order = await api('POST', '/orders', { token, status: 201 });
        assert.ok(replicas.includes(cart.replica) && replicas.includes(order.replica));
        orders.push(order.data.data.id);
    }
    const smtpIds = async () => JSON.parse(await container('smtp', 'node', '-e',
        "const fs=require('node:fs'); console.log(fs.existsSync('/tmp/mail.json')?fs.readFileSync('/tmp/mail.json','utf8'):'[]')"))
        .map(mail => Number(mail.match(/^Subject: NovaCart order #(\d+) confirmed\s*$/m)?.[1]));
    await waitFor('SMTP did not accept every test order.', async () => {
        const accepted = await smtpIds();
        return orders.every(id => accepted.includes(id));
    });
    const byOrder = await waitFor('Missing worker attribution for accepted SMTP orders.', async () => {
        const entries = await Promise.all(workers.map(async name => {
            const { stdout, stderr } = await command('logs', services[name].Id);
            return stdout + '\n' + stderr;
        }));
        const handled = entries.flatMap(lines => lines.split('\n'))
            .flatMap(line => {
                const match = line.match(/Order event processed\. (\{.*\})\s*$/);
                return match ? [JSON.parse(match[1])] : [];
            }).filter(entry => entry.path === 'mail' && orders.includes(entry.order_id));
        return handled.length >= orders.length && handled;
    });
    const accepted = await smtpIds();
    for (const id of orders) {
        assert.equal(accepted.filter(order => order === id).length, 1, `SMTP acceptance count for order ${id}`);
        assert.equal(byOrder.filter(event => event.order_id === id).length, 1, `Worker success count for order ${id}`);
    }
    assert.deepEqual([...new Set(byOrder.map(event => event.worker))].sort(), activeWorkers);
    console.log(`Mail orders ${orders.join(', ')} accepted once each:`, Object.fromEntries(
        activeWorkers.map(name => [name, byOrder.filter(event => event.worker === name).length])));
    return orders;
}

async function collectReplicas(probe) {
    const seen = new Set();
    for (let i = 0; i < 15 && seen.size < 3; i++) seen.add((await probe()).replica);
    assert.deepEqual([...seen].sort(), replicas);
}

try {
    await k6('distribution');
    const run = randomUUID().slice(0, 8);
    const login = async (email, password) => (await api('POST', '/login', { body: { email, password } })).data.token;
    const admin = await login(process.env.ADMIN_EMAIL || 'admin@example.com', process.env.ADMIN_PASSWORD);
    const buyer = (await api('POST', '/register', { status: 201, body: {
        username: `r5${run}`, email: 'controlled@example.test',
        password: 'R5CustomerDemo123!', password_confirmation: 'R5CustomerDemo123!',
    } })).data.token;
    await collectReplicas(() => api('GET', '/me', { token: buyer }));
    const category = (await api('POST', '/admin/categories', { token: admin, status: 201, body: { name: `Scale ${run}` } })).data.data;
    const form = new FormData();
    for (const [field, value] of Object.entries({ title: `Scale ${run}`, description: 'Disposable product', price: '15.00', stock_quantity: '20', category_id: String(category.id) })) {
        form.set(field, value);
    }
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    form.set('image', new Blob([png], { type: 'image/png' }), 'pixel.png');
    const product = (await api('POST', '/admin/products', { token: admin, body: form, status: 201 })).data.data;
    await collectReplicas(async () => {
        const result = await api('GET', `/products/${product.id}`, { token: buyer });
        assert.equal(result.data.data.image_path, product.image_path);
        assert.equal(result.data.data.stock_quantity, 20);
        assert.ok(result.headers.get('etag'), 'Every replica must provide the performance ETag.');
        return result;
    });
    const image = await fetch(`${base}/storage/${product.image_path}`, { signal: AbortSignal.timeout(5000) });
    assert.equal(image.status, 200);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
    const redisDb = /^REDIS_CATALOG_DB=(\d+)$/.exec(services.app.Config.Env.find(entry => entry.startsWith('REDIS_CATALOG_DB=')))?.[1];
    assert.ok(redisDb, 'Missing Redis catalog database configuration.');
    assert.match(await container('redis', 'redis-cli', '-n', redisDb, '--scan', '--pattern', '*catalog:detail:*'), /catalog:detail:/);
    await api('POST', `/cart/${product.id}`, { token: buyer, body: { quantity: 1 } });
    await collectReplicas(async () => {
        const cart = await api('GET', '/cart', { token: buyer });
        assert.equal(cart.data.data.item_count, 1);
        assert.equal(cart.data.data.items[0].product.id, product.id);
        return cart;
    });
    await api('DELETE', '/cart', { token: buyer });
    console.log('All three apps agreed on JWT, cart and catalog state. Redis held the catalog entry and Nginx served the uploaded bytes.');

    await consumers(3);
    await malformedQuarantine();
    const adminEvents = await subscribe(admin, 'private-admin.orders');
    const originalOrders = await mailBatch(buyer, product.id, workerLabels);
    await stopThenRestore('mail-worker-2', async stop => {
        await stop();
        await consumers(2);
        await mailBatch(buyer, product.id, ['mail-worker-1', 'mail-worker-3']);
    });
    await consumers(3);
    const orderId = originalOrders[0];
    const orderMatches = message => JSON.parse(message.data).order_id === orderId;
    await adminEvents('order.created', orderMatches);
    const ownerEvents = await subscribe(buyer, `private-orders.${orderId}`);
    await checkFailover(async () => {
        const updated = await api('PATCH', `/admin/orders/${orderId}/status`, { token: admin, body: { status: 'completed' } });
        assert.ok(['app-1', 'app-3'].includes(updated.replica));
        const message = await ownerEvents('order.status_changed', orderMatches);
        assert.equal(JSON.parse(message.data).order.status, 'completed');
        const read = await api('GET', `/orders/${orderId}`, { token: buyer });
        assert.equal(read.data.data.status, 'completed');
        console.log('Authenticated status update and its WebSocket event succeeded with app-2 stopped.');
    });
    await collectReplicas(async () => {
        const response = await api('GET', `/orders/${originalOrders[0]}`, { token: buyer });
        assert.equal(response.data.data.id, originalOrders[0]);
        return response;
    });
    await api('POST', '/logout', { token: buyer });
    await collectReplicas(() => api('GET', '/me', { token: buyer, status: 401 }));
    const loginReplicas = new Set();
    for (let i = 0; i < 7; i++) {
        const result = await api('POST', '/login', { body: { email: `lock${run}@example.test`, password: 'wrong' }, status: i < 6 ? 422 : 429 });
        loginReplicas.add(result.replica);
    }
    assert.deepEqual([...loginReplicas].sort(), replicas);
    console.log('Checkout data, JWT revocation, and login throttling are shared across all three replicas.');
} finally {
    for (const ws of sockets) ws.close();
    await rm(dir, { recursive: true, force: true });
}
