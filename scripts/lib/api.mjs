// Shared helpers for the acceptance scripts: one cookie jar, JSON bodies,
// Set-Cookie capture so a login carries across requests, and status helpers.
export function createApiClient(base) {
  let cookie = '';

  async function request(method, path, body, options = {}) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (options.auth !== false && cookie) headers.cookie = cookie;

    const response = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookies = response.headers.getSetCookie?.() ?? [];
    if (setCookies.length) cookie = setCookies.map((item) => item.split(';')[0]).join('; ');
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: response.status, data };
  }

  return { request };
}

export function createChecker() {
  let failures = 0;
  function check(condition, message) {
    if (condition) {
      console.log(`PASS ${message}`);
      return true;
    }
    failures += 1;
    console.error(`FAIL ${message}`);
    return false;
  }
  return {
    check,
    get failures() {
      return failures;
    },
  };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isOk(status) {
  return status >= 200 && status < 300;
}

/** Poll a run until `predicate(run)` holds; returns the last run payload. */
export async function waitForRun(client, runId, predicate, { attempts = 60, interval = 500 } = {}) {
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const response = await client.request('GET', `/runs/${runId}`);
    last = response.data;
    if (last && predicate(last)) return last;
    await sleep(interval);
  }
  return last;
}
