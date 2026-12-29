import pkg from 'dd-trace';
import { ENVIRONMENT, SERVICE } from './env.js';
import { maskAlchemyKey } from './redactUrl.js';

const { tracer } = pkg;

tracer.init({
  env: ENVIRONMENT,
  // Service name that appears in the Datadog UI
  service: SERVICE,
  // Include trace ID in log messages
  logInjection: ENVIRONMENT !== 'test',
  // Collect metrics on NodeJS CPU, memory, heap, event loop delay, GC events, etc.
  // See https://docs.datadoghq.com/tracing/runtime_metrics/nodejs#data-collected
  // for a list of statsd metrics.
  runtimeMetrics: ENVIRONMENT !== 'test',
  // Log configuration on startup
  startupLogs: ENVIRONMENT === 'prod',
});

tracer.use('express', {
  enabled: true,
  service: SERVICE,
  blocklist: ['/_health'],
});

tracer.use('pg', {
  enabled: true,
  service: SERVICE,
});

// dd-trace records the path of each outgoing request, and Alchemy takes its API key in the path. ethers calls Alchemy
// with http and viem calls it with fetch. dd-trace has a separate integration for each, so both need this hook.
const clientHooks = {
  request: (span?: any, req?: any) => {
    // http passes a ClientRequest, fetch passes a Request.
    const url = typeof req?.url === 'string' ? req.url : `${req?.protocol}//${req?.host}${req?.path}`;
    const maskedUrl = maskAlchemyKey(url);
    if (maskedUrl) {
      span?.setTag('http.url', maskedUrl);
    }
  },
};

tracer.use('http', {
  enabled: true,
  service: SERVICE,
  client: { hooks: clientHooks },
});

tracer.use('fetch', {
  enabled: true,
  service: SERVICE,
  hooks: clientHooks,
});

tracer.use('http2', {
  enabled: true,
  service: SERVICE,
});

tracer.use('net', {
  enabled: true,
  service: SERVICE,
});
