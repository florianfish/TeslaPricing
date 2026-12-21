// Interrogation de l'API Tesla FindUs via Bright Data Web Unlocker.
// Akamai refuse les requêtes serveur directes : Bright Data les fait passer par un navigateur
// et une IP résidentielle. On ne garde que les champs utiles de la réponse, comme l'extension.

export interface BrightDataConfig {
  token: string;
  zone: string;
  country?: string;
  endpoint?: string; // remplaçable pour les tests
  timeoutMs?: number;
}

export interface FindUsResult {
  // 200 : tarifs reçus ; 404 : identifiant inconnu de Tesla ; 429 / 403 : limité ou bloqué par Tesla ;
  // 503 : raté passager (réponse vide, Bright Data 5xx, délai dépassé) ; 0 : erreur de configuration
  // Bright Data (zone, clé, crédit…)
  status: number;
  data?: Record<string, unknown>;
  detail: string;
  // Bright Data bride la zone (« auto-throttled due to low success rate ») : il faut ralentir tout le relevé
  throttled?: boolean;
}

// Message de Bright Data quand le taux de réussite de la zone s'effondre (20/12/2026 : ≈ 13 % de réussite,
// zone limitée à 10 requêtes / min). Le retenter vite aggrave le bridage.
const THROTTLED = /auto-throttled/i;

export const FINDUS_FIELDS = ['effectivePricebooks', 'publicStallCount', 'maxPowerKw', 'openToNonTeslas'];

export const findUsUrl = (id: string) =>
  `https://www.tesla.com/api/findus/get-charger-details?locationSlug=${encodeURIComponent(id)}` +
  '&programType=supercharger&locale=fr-FR&isInHkMoTw=false';

const clean = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 200);

export async function fetchFindUs(id: string, config: BrightDataConfig): Promise<FindUsResult> {
  const body: Record<string, string> = { zone: config.zone, url: findUsUrl(id), format: 'raw' };
  if (config.country) body.country = config.country;

  let res: Response;
  try {
    res = await fetch(config.endpoint || 'https://api.brightdata.com/request', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs ?? 120000),
    });
  } catch (e: any) {
    return { status: 503, detail: `erreur réseau : ${e?.message || e}` };
  }

  const text = await res.text();
  if (THROTTLED.test(text)) return { status: 429, throttled: true, detail: `bridé par Bright Data : ${clean(text)}` };
  if (!res.ok) {
    // Erreur de Bright Data lui-même : 4xx = configuration (zone inconnue, clé refusée, crédit épuisé…),
    // 5xx = panne passagère
    const brdError = res.headers.get('x-brd-error');
    return { status: res.status >= 500 ? 503 : 0, detail: `Bright Data HTTP ${res.status} : ${clean(brdError || text)}` };
  }
  // Réponse vide : raté passager de Bright Data (≈ 1 station sur 6 lors du premier relevé complet)
  if (!text.trim()) return { status: 503, detail: 'réponse vide' };

  // Réponse refusée par Tesla et relayée par Bright Data (« response status was rejected: 429 status code »)
  const rejected = text.match(/rejected:\s*(\d{3})/i);
  if (rejected) return { status: Number(rejected[1]), detail: `Tesla HTTP ${rejected[1]}` };
  if (/captcha|protection page|access denied|cpr_chlge/i.test(text) || /^\s*<(!doctype|html)/i.test(text)) {
    return { status: 403, detail: `bloqué par Tesla : ${clean(text)}` };
  }

  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    return { status: 503, detail: `réponse non JSON : ${clean(text)}` };
  }
  const data = json?.data?.data;
  if (!data || typeof data !== 'object') return { status: 404, detail: 'station inconnue de Tesla' };

  const kept: Record<string, unknown> = {};
  for (const k of FINDUS_FIELDS) if (k in data) kept[k] = data[k];
  return { status: 200, data: kept, detail: 'OK' };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Cadence commune à toutes les files du relevé : au plus une requête Bright Data tous les `intervalMs`.
// Sans limite au départ ; slowDown() l'impose quand Bright Data bride la zone.
export class RequestPacer {
  private nextAt = 0;
  constructor(public intervalMs = 0) {}

  async wait(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.nextAt);
    this.nextAt = at + this.intervalMs;
    if (at > now) await sleep(at - now);
  }

  // Vrai si la cadence vient d'être ralentie (pour ne l'annoncer qu'une fois)
  slowDown(intervalMs: number): boolean {
    if (intervalMs <= this.intervalMs) return false;
    // La requête suivante attend déjà le nouvel intervalle : la zone vient d'être bridée
    this.nextAt = Math.max(this.nextAt, Date.now()) + intervalMs - this.intervalMs;
    this.intervalMs = intervalMs;
    return true;
  }
}

// Interroger une station : identifiants dans l'ordre (locationId puis slug), en retentant le même
// identifiant après une pause quand Tesla limite (429) ou bloque (403, captcha), ou après un raté
// passager (503 : réponse vide, Bright Data 5xx, délai dépassé ; pause plus courte). Quand Bright Data bride
// la zone, onThrottle() permet au relevé de ralentir sa cadence commune (pacer) : pas de pause en plus.
const RETRYABLE = new Set([429, 403, 503]);

export async function fetchStation(
  candidates: string[],
  config: BrightDataConfig,
  options: {
    retries?: number;
    retryPauseMs?: number;
    pacer?: RequestPacer;
    onThrottle?: () => void;
    onAttempt?: (candidate: string, r: FindUsResult, attempt: number) => void;
  } = {}
): Promise<FindUsResult & { candidate?: string; requests: number }> {
  const retries = options.retries ?? 2;
  const pause = options.retryPauseMs ?? 20000;
  let last: FindUsResult = { status: 404, detail: 'aucun identifiant Tesla' };
  let requests = 0;

  for (const candidate of candidates) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0 && !last.throttled) await sleep((last.status === 503 ? Math.min(pause, 5000) : pause) * attempt);
      await options.pacer?.wait();
      requests++;
      last = await fetchFindUs(candidate, config);
      options.onAttempt?.(candidate, last, attempt);
      if (last.throttled) options.onThrottle?.();
      if (!RETRYABLE.has(last.status)) break;
    }
    if (last.status === 200) return { ...last, candidate, requests };
    // Seul un identifiant inconnu (404) justifie d'essayer le suivant ; blocage ou erreur Bright Data : on s'arrête
    if (last.status !== 404) break;
  }
  return { ...last, requests };
}
