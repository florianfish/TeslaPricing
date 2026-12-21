import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchFindUs, fetchStation, findUsUrl, RequestPacer } from '../scripts/lib/brightdata';

const config = { token: 'jeton', zone: 'web_unlocker1', country: 'fr' };
const originalFetch = globalThis.fetch;

// Réponse de l'API Bright Data : corps relayé tel quel (format « raw »)
const reply = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers });

const findUsBody = JSON.stringify({
  data: {
    data: {
      name: 'Lexy',
      effectivePricebooks: [{ feeType: 'CHARGING', vehicleMakeType: 'TSLA', rateBase: 0.4 }],
      publicStallCount: 12,
      maxPowerKw: 250,
      openToNonTeslas: true,
      siteAddress: { city: 'Lexy' },
    },
  },
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('fetchFindUs', () => {
  it('interroge FindUs via Bright Data et ne garde que les champs utiles', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(findUsBody));
    globalThis.fetch = fetchMock;

    const r = await fetchFindUs('444407', config);

    expect(r.status).toBe(200);
    expect(r.data).toEqual({
      effectivePricebooks: [{ feeType: 'CHARGING', vehicleMakeType: 'TSLA', rateBase: 0.4 }],
      publicStallCount: 12,
      maxPowerKw: 250,
      openToNonTeslas: true,
    });
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.brightdata.com/request');
    expect(options.headers.Authorization).toBe('Bearer jeton');
    expect(JSON.parse(options.body)).toEqual({ zone: 'web_unlocker1', url: findUsUrl('444407'), format: 'raw', country: 'fr' });
  });

  it('distingue limite Tesla (429), blocage (403), station inconnue (404), raté passager (503) et erreur de configuration (0)', async () => {
    const cases: [Response, number][] = [
      [reply('response status was rejected: 429 status code'), 429],
      [reply('captcha or protection page found'), 403],
      [reply('<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD></HTML>'), 403],
      [reply(JSON.stringify({ data: { data: null } })), 404],
      [reply('zone "web_unlocker1" not found', 400), 0],
      [reply('pas du JSON'), 503],
      [reply(''), 503],
      [reply('<html><title>502 Bad Gateway</title></html>', 502), 503],
    ];
    for (const [response, status] of cases) {
      globalThis.fetch = vi.fn().mockResolvedValue(response);
      expect((await fetchFindUs('1', config)).status).toBe(status);
    }
  });

  it('reconnaît le bridage de la zone par Bright Data (taux de réussite trop bas)', async () => {
    const message = 'The request was auto-throttled due to low success rate. Please decrease your request rate to 10/min.';
    for (const response of [reply(message), reply(message, 429)]) {
      globalThis.fetch = vi.fn().mockResolvedValue(response);
      expect(await fetchFindUs('1', config)).toMatchObject({ status: 429, throttled: true });
    }
  });

  it('remonte le message d’erreur de Bright Data', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(reply('zone "web_unlocker1" not found', 400));
    expect((await fetchFindUs('1', config)).detail).toBe('Bright Data HTTP 400 : zone "web_unlocker1" not found');
  });
});

describe('fetchStation', () => {
  it('essaie le slug quand le locationId est inconnu', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(JSON.stringify({ data: { data: null } })))
      .mockResolvedValueOnce(reply(findUsBody));
    globalThis.fetch = fetchMock;

    const r = await fetchStation(['444407', 'lexysupercharger'], config, { retryPauseMs: 0 });
    expect(r).toMatchObject({ status: 200, candidate: 'lexysupercharger', requests: 2 });
  });

  it('retente le même identifiant après une limite Tesla, sans passer au slug', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply('response status was rejected: 429 status code'))
      .mockResolvedValueOnce(reply('captcha or protection page found'))
      .mockResolvedValueOnce(reply(findUsBody));
    globalThis.fetch = fetchMock;

    const r = await fetchStation(['417068', 'carpiquetsupercharger'], config, { retryPauseMs: 0 });
    expect(r).toMatchObject({ status: 200, candidate: '417068', requests: 3 });
    expect(fetchMock.mock.calls.every(([, o]) => JSON.parse(o.body).url === findUsUrl('417068'))).toBe(true);
  });

  it('retente après une réponse vide ou une panne Bright Data', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(''))
      .mockResolvedValueOnce(reply('Bad Gateway', 502))
      .mockResolvedValueOnce(reply(findUsBody));
    globalThis.fetch = fetchMock;

    expect(await fetchStation(['30179', 'slug'], config, { retryPauseMs: 0 })).toMatchObject({ status: 200, candidate: '30179', requests: 3 });
  });

  it('retente après un délai dépassé', async () => {
    globalThis.fetch = vi.fn().mockRejectedValueOnce(new Error('The operation was aborted due to timeout')).mockResolvedValueOnce(reply(findUsBody));
    expect(await fetchStation(['29713'], config, { retryPauseMs: 0 })).toMatchObject({ status: 200, requests: 2 });
  });

  it('abandonne la station après les essais, ou dès une erreur de configuration Bright Data', async () => {
    globalThis.fetch = vi.fn().mockImplementation(async () => reply('response status was rejected: 429 status code'));
    expect(await fetchStation(['1', 'slug'], config, { retries: 1, retryPauseMs: 0 })).toMatchObject({ status: 429, requests: 2 });

    globalThis.fetch = vi.fn().mockImplementation(async () => reply('zone inconnue', 400));
    expect(await fetchStation(['1', 'slug'], config, { retryPauseMs: 0 })).toMatchObject({ status: 0, requests: 1 });
  });

  it('signale le bridage de Bright Data et le retente sans pause en plus, au rythme du pacer', async () => {
    const throttled = 'The request was auto-throttled due to low success rate. Please decrease your request rate to 10/min.';
    globalThis.fetch = vi.fn().mockResolvedValueOnce(reply(throttled)).mockResolvedValueOnce(reply(findUsBody));
    const pacer = new RequestPacer();
    const onThrottle = vi.fn(() => pacer.slowDown(1));
    const started = Date.now();

    // Pause de 60 s après un 429 de Tesla : elle ne doit pas s'appliquer au bridage de Bright Data
    const r = await fetchStation(['417068'], config, { retryPauseMs: 60_000, pacer, onThrottle });
    expect(r).toMatchObject({ status: 200, requests: 2 });
    expect(onThrottle).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('RequestPacer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ne limite rien tant que la cadence n’est pas ralentie', async () => {
    const pacer = new RequestPacer();
    const started = Date.now();
    await Promise.all([pacer.wait(), pacer.wait(), pacer.wait()]);
    expect(Date.now() - started).toBeLessThan(100);
  });

  it('espace les requêtes de toutes les files une fois ralenti, et ne s’annonce qu’une fois', async () => {
    vi.useFakeTimers();
    const pacer = new RequestPacer();
    expect(pacer.slowDown(7500)).toBe(true);
    expect(pacer.slowDown(7500)).toBe(false);
    expect(pacer.slowDown(1000)).toBe(false);

    const times: number[] = [];
    const t0 = Date.now();
    const lanes = [0, 1, 2].map(() => pacer.wait().then(() => times.push(Date.now() - t0)));
    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.all(lanes);
    expect(times.sort((a, b) => a - b)).toEqual([7500, 15000, 22500]);
  });
});
