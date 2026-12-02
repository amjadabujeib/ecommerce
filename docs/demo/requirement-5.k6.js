import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const base = __ENV.R5_URL;
if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(base)) {
    throw new Error('R5_URL must be the disposable loopback endpoint.');
}

const replicas = ['app-1', 'app-2', 'app-3'];
const phase = __ENV.R5_PHASE || 'distribution';
const sustained = { executor: 'constant-arrival-rate', rate: 12, timeUnit: '1s', duration: '35s', preAllocatedVUs: 16 };
const workloads = {
    distribution: { executor: 'shared-iterations', vus: 20, iterations: 500, maxDuration: '40s' },
    failover: sustained,
    monitoring: sustained,
    recovered: { executor: 'shared-iterations', vus: 8, iterations: 48, maxDuration: '20s' },
};
if (!Object.hasOwn(workloads, phase)) throw new Error('Use distribution, failover, monitoring or recovered for R5_PHASE.');

const responses = new Counter('replica_responses');
const thresholds = {
    checks: ['rate==1'],
    http_req_failed: ['rate==0'],
    ...(workloads[phase].executor === 'constant-arrival-rate'
        ? { dropped_iterations: ['count==0'] }
        : { iterations: [`count==${workloads[phase].iterations}`] }),
    ...Object.fromEntries(replicas.map(replica => [`replica_responses{replica:${replica}}`, ['count>0']])),
};

export const options = {
    scenarios: { [phase]: workloads[phase] },
    thresholds,
    discardResponseBodies: true,
    summaryTrendStats: ['p(95)'],
};

export default function () {
    // The shop route invokes Laravel without hitting the per-IP API limiter.
    const response = http.get(`${base}/`, { redirects: 0, timeout: '8s' });
    const replica = response.headers['X-Served-By'];
    const valid = check(response, {
        'shop returned HTTP 200': r => r.status === 200,
        'known app replica served response': () => replicas.includes(replica),
    });
    if (valid) responses.add(1, { replica });
}

export function handleSummary({ metrics }) {
    const total = metrics.http_reqs?.values.count ?? 0;
    const split = replicas.map(replica => {
        const count = metrics[`replica_responses{replica:${replica}}`]?.values.count ?? 0;
        return `${replica}=${count}`;
    });
    return { stdout: `${phase}: ${total} requests | ${split.join(' | ')} | p95 ${metrics.http_req_duration?.values['p(95)']?.toFixed(2) ?? 'n/a'} ms\n` };
}
