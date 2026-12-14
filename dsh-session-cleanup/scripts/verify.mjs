#!/usr/bin/env node
/**
 * dsh-session-cleanup — host smoke test.
 *
 * Checks that the running DSH host exposes the plugin's HTTP route
 * `POST /dsh-session-cleanup/delete` without deleting anything real:
 * the probe id is a random `session-verify-...` that cannot exist.
 *
 * Why a baseline probe: a missing route and a plugin that rejects a bad body
 * can both answer 4xx. The script first POSTs to a random unknown path; if the
 * server answers 404 (or a non-JSON page), the route genuinely does not exist.
 * If the same server answers JSON on /dsh-session-cleanup/delete, the route is
 * mounted and the plugin itself decided the response.
 *
 * Usage:
 *   node scripts/verify.mjs [--url http://127.0.0.1:58495] [--timeout 10000] [--json] [--expect-live]
 *
 * Exit codes:
 *   0 = plugin route is active (any JSON answer from the route)
 *   2 = plugin route is not mounted (baseline 404) — install or wait for HMR
 *   1 = failure: server unreachable / unexpected transport error
 *   With --expect-live every outcome other than "active" exits 1, so the script
 *   can be used as a hard post-install gate.
 */

// The desktop app serves the GUI on a port picked at launch. 58495 is the usual
// default; override with --url or DSH_GUI_URL (observed live ports: 58495, 51081).
const DEFAULT_URL = process.env.DSH_GUI_URL ?? 'http://127.0.0.1:58495';
const ROUTE = '/dsh-session-cleanup/delete';

function printHelp() {
  process.stdout.write(`dsh-session-cleanup host smoke test

Usage:
  node scripts/verify.mjs [options]

Options:
  --url <base>     Host GUI base URL (default: $DSH_GUI_URL or ${DEFAULT_URL})
  --timeout <ms>   Per-request timeout (default: 10000)
  --json           Print a machine-readable JSON result
  --expect-live    Exit 1 unless the route is active (post-install gate)
  -h, --help       Show this help

Exit codes: 0 active, 2 not mounted, 1 unreachable/unexpected.
`);
}

function parseArgs(argv) {
  const options = { url: DEFAULT_URL, timeout: 10_000, json: false, expectLive: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} requires a value`);
      i += 1;
      return next;
    };
    switch (arg) {
      case '--url':
        options.url = value();
        break;
      case '--timeout': {
        const timeout = Number(value());
        if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('--timeout must be a positive number of milliseconds');
        options.timeout = timeout;
        break;
      }
      case '--json':
        options.json = true;
        break;
      case '--expect-live':
        options.expectLive = true;
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg} (see --help)`);
    }
  }
  options.url = options.url.replace(/\/+$/, '');
  return options;
}

async function post(baseUrl, route, body, timeout) {
  const startedAt = Date.now();
  let response;
  try {
    response = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    const code = error?.cause?.code ?? error?.code ?? error?.name ?? 'error';
    throw new Error(`network error on POST ${route}: ${code} (${error?.cause?.message ?? error?.message})`);
  }
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return {
    route,
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    json,
    text: text.slice(0, 400),
    ms: Date.now() - startedAt,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return 0;
  }
  const probeId = `session-verify-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const unknownRoute = `/__dsh-session-cleanup-verify__/${Math.random().toString(36).slice(2, 10)}`;
  const result = {
    url: options.url,
    active: false,
    expectLive: options.expectLive,
    exitCode: 1,
    baseline: undefined,
    route: undefined,
    probeId,
    reason: '',
  };

  try {
    result.baseline = await post(options.url, unknownRoute, {}, options.timeout);
  } catch (error) {
    result.reason = error.message;
    return finish(options, result);
  }

  const baselineJson = result.baseline.json !== undefined;
  // The web server answers unknown paths with 404 (GET) / 405 (non-GET) and an
  // empty body; a mounted plugin route answers JSON, success or structured error.
  const baselineMissing = !baselineJson && (result.baseline.status === 404 || result.baseline.status === 405);

  try {
    result.route = await post(options.url, ROUTE, { sessionId: probeId }, options.timeout);
  } catch (error) {
    result.reason = error.message;
    return finish(options, result);
  }

  const mounted = result.route.json !== undefined;
  if (!baselineMissing) {
    result.reason = `baseline probe returned HTTP ${result.baseline.status} (${baselineJson ? 'JSON' : 'non-JSON'}) instead of 404/405; cannot distinguish route presence — inspect manually`;
    result.exitCode = 1;
    return finish(options, result);
  }

  if (mounted) {
    const okFlag = result.route.json?.ok;
    result.active = true;
    result.exitCode = 0;
    result.reason = okFlag === false
      ? 'route is mounted and correctly rejected the bogus session id'
      : `route is mounted (HTTP ${result.route.status}, JSON response)`;
    return finish(options, result);
  }

  const routeMissing = result.route.status === 404 || result.route.status === 405;
  result.exitCode = routeMissing ? 2 : 1;
  result.reason = routeMissing
    ? `route not mounted (HTTP ${result.route.status} with non-JSON body): install the plugin for this profile, or wait for HMR to recompose`
    : `unexpected HTTP ${result.route.status} with non-JSON body; cannot confirm the route`;
  return finish(options, result);
}

function finish(options, result) {
  if (options.expectLive && result.exitCode !== 0) {
    result.exitCode = 1;
    result.reason = `expected the plugin route to be live, but it is not — ${result.reason}`;
  }
  report(options, result);
  return result.exitCode;
}

function report(options, result) {
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, undefined, 2)}\n`);
  } else {
    const label = result.exitCode === 0 ? 'ACTIVE' : result.exitCode === 2 ? 'NOT MOUNTED' : 'FAILED';
    process.stdout.write(`dsh-session-cleanup verify: ${label}\n`);
    process.stdout.write(`  base url : ${result.url}\n`);
    process.stdout.write(`  probe id : ${result.probeId}\n`);
    if (result.baseline !== undefined) {
      process.stdout.write(`  baseline : POST ${result.baseline.route} -> HTTP ${result.baseline.status} (${result.baseline.json !== undefined ? 'JSON' : 'non-JSON'}, ${result.baseline.ms} ms)\n`);
    }
    if (result.route !== undefined) {
      process.stdout.write(`  route    : POST ${ROUTE} -> HTTP ${result.route.status} (${result.route.json !== undefined ? 'JSON' : 'non-JSON'}, ${result.route.ms} ms)\n`);
      if (result.route.json !== undefined) {
        process.stdout.write(`  response : ${JSON.stringify(result.route.json).slice(0, 400)}\n`);
      } else if (result.route.text !== '') {
        process.stdout.write(`  body     : ${result.route.text.slice(0, 200)}\n`);
      }
    }
    process.stdout.write(`  reason   : ${result.reason}\n`);
  }
  if (result.exitCode !== 0) process.stderr.write(`verify: ${result.reason}\n`);
}

try {
  process.exitCode = await main();
} catch (error) {
  process.stderr.write(`error: ${error?.message ?? error}\n`);
  process.exitCode = 1;
}
