import { Plugin } from '@/types/plugin';
import { FetchInit, fetchApi } from '@libs/fetch';
import { FilterTypes, Filters } from '@libs/filterInputs';
import { CheerioAPI, load as parseHTML } from 'cheerio';
import { gcm } from '@libs/aes';
import { storage } from '@libs/storage';
import {
  PluginError,
  createPluginError,
  httpError,
  isPluginError,
} from '@libs/pluginError';
//thanks 
// wtr-lab rate-limits by IP, so every request counts. Keep chapter loads
// spaced out and cheap, and stop sending requests once the site says no.
const CHAPTER_FETCH_GAP_MS = 1000;
const SESSION_NOTE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_RATE_LIMIT_WAIT_MS = 60 * 1000;
const CHALLENGE_COOLDOWN_MS = 15 * 1000;

function decodeReveal(b64: string): string {
  try {
    const clean = b64.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    if (!/^[A-Za-z0-9+/]*$/.test(clean) || clean.length % 4 === 1) return '';
    const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
    if (typeof atob === 'function') {
      const bytes = Uint8Array.from(atob(padded), c => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    }
    return '';
  } catch {
    return '';
  }
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function resolveTokens(
  str: string | undefined | null,
  escapeHtmlFlag = false,
): string {
  if (!str) return '';
  return str.replace(
    // eslint-disable-next-line no-control-regex
    /%\{(?:"([^"]*)":\s*"?([A-Za-z0-9+/=_-]+)"?|([^|{}%\u0000-\u001F\u007F\u2028\u2029]+?)\s*\|\s*([A-Za-z0-9+/=_-]+))\}/g,
    (match, safe1, b64_1, safe2, b64_2) => {
      const safe = (safe1 ?? safe2 ?? '').trim();
      const b64 = (b64_1 ?? b64_2 ?? '').trim();
      const decoded = decodeReveal(b64);
      const result = decoded || safe;
      if (result) {
        return escapeHtmlFlag ? escapeHtml(result) : result;
      }
      return match;
    },
  );
}

/**
 * Milliseconds to wait per a Retry-After header, which is either a number of
 * seconds or an HTTP date. Missing, past or unparseable values give the
 * default. The server's own delay is never shortened.
 */
function retryAfterMs(header: string | null): number {
  const value = (header || '').trim();
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    if (seconds > 0) return seconds * 1000;
  } else if (value) {
    const waitMs = Date.parse(value) - Date.now();
    if (waitMs > 0) return waitMs;
  }
  return DEFAULT_RATE_LIMIT_WAIT_MS;
}

class WTRLAB implements Plugin.PluginBase {
  id = 'WTRLAB';
  name = 'WTR-LAB';
  site = 'https://wtr-lab.com/';
  version = '1.2.7';
  icon = 'src/en/wtrlab/icon.png';
  sourceLang = 'en/';
  baggage = '';
  trace = '';

  pluginSettings = {
    signInUrl: {
      value: '',
      label:
        'Sign-in link — request "Continue with Email" on wtr-lab, then paste the full link from that email here (the plugin reads the token out of it and redeems it). Clear this field once AI chapters load; links are single-use and short-lived.',
      type: 'Text',
    },
    sessionCookie: {
      value: '',
      label:
        'Session cookie (fallback) — usually leave EMPTY. Android replaces this header with its own stored cookies whenever it has any, so the sign-in link above is the reliable route.',
      type: 'Text',
    },
    preferredMode: {
      value: 'ai',
      label: 'Preferred translation',
      type: 'Select',
      options: [
        { label: 'AI', value: 'ai' },
        { label: 'Web+', value: 'webplus' },
        { label: 'Web', value: 'web' },
        { label: 'Custom — set the id below', value: 'custom' },
      ],
    },
    customMode: {
      value: '',
      label:
        'Custom translation id — only used when "Custom" is selected above. This is the value wtr-lab sends as "translate" in its /api/reader/get request.',
      type: 'Text',
    },
    fallbackToWeb: {
      value: true,
      label: 'Fall back to Web when the preferred translation is unavailable',
      type: 'Switch',
    },
    showModeNotice: {
      value: true,
      label: 'Show which translation was used at the top of each chapter',
      type: 'Switch',
    },
  };

  /** Full Cookie header value supplied by the user in plugin settings. */
  get sessionCookie(): string {
    return (storage.get<string>('sessionCookie') || '').trim();
  }

  /** When the site last turned us away, and the error to replay until then. */
  blockedUntil = 0;
  blockedError: ReturnType<typeof createPluginError> | null = null;

  /** Earliest time the next chapter load may start. */
  nextChapterFetchAt = 0;

  sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /** Space chapter loads at least CHAPTER_FETCH_GAP_MS apart. */
  async paceChapterFetch(): Promise<void> {
    // Reserve the slot before waiting so overlapping calls queue up one gap
    // apart instead of all waking at the same moment.
    const startAt = Math.max(Date.now(), this.nextChapterFetchAt);
    this.nextChapterFetchAt = startAt + CHAPTER_FETCH_GAP_MS;
    const waitMs = startAt - Date.now();
    if (waitMs > 0) await this.sleep(waitMs);
  }

  /**
   * Replay the last block instead of sending another request while it lasts.
   * The app starts the next queued download right after a failure, so without
   * this a rate limit or challenge is hit once per remaining chapter.
   */
  assertNotCoolingDown(): void {
    if (this.blockedError && Date.now() < this.blockedUntil) {
      throw this.blockedError;
    }
    this.blockedError = null;
  }

  private block(
    error: ReturnType<typeof createPluginError>,
    waitMs: number,
  ): ReturnType<typeof createPluginError> {
    this.blockedError = error;
    this.blockedUntil = Date.now() + waitMs;
    return error;
  }

  /**
   * Throw when the site refused the request instead of answering it.
   *
   * - A Cloudflare challenge is marked `cf-mitigated: challenge` and needs
   *   WebView to solve. Parsing it as wtr-lab markup used to surface as
   *   "Could not find __NEXT_DATA__" or a JSON syntax error.
   * - 429 means slow down. Retry-After is honored, and requests stop until it
   *   passes.
   * - A 403/503 that is not JSON is Cloudflare's own block page. A JSON 403
   *   comes from the origin (login required and the like) and is left to the
   *   caller.
   */
  assertNotChallenged(res: Response): void {
    if (res.headers.get('cf-mitigated') === 'challenge') {
      throw this.block(
        createPluginError(PluginError.Cloudflare, {
          status: res.status,
          url: res.url || undefined,
          message: `Cloudflare protection detected (HTTP ${res.status}). Please open the plugin in WebView to solve the challenge, then try again.`,
        }),
        CHALLENGE_COOLDOWN_MS,
      );
    }
    if (res.status === 429) {
      const waitMs = retryAfterMs(res.headers.get('retry-after'));
      throw this.block(
        createPluginError(PluginError.RateLimited, {
          status: 429,
          url: res.url || undefined,
          message: `${PluginError.RateLimited} Wait about ${Math.ceil(waitMs / 1000)}s before retrying.`,
        }),
        waitMs,
      );
    }
    const isJson = (res.headers.get('content-type') || '').includes('json');
    if ((res.status === 403 || res.status === 503) && !isJson) {
      throw this.block(
        httpError(res.status, undefined, res.url || undefined),
        CHALLENGE_COOLDOWN_MS,
      );
    }
  }

  /** True for the errors that mean the site is refusing us, not that a page is odd. */
  isBlockError(error: unknown): boolean {
    return (
      isPluginError(error) &&
      (error.code === PluginError.Cloudflare ||
        error.code === PluginError.Captcha ||
        error.code === PluginError.RateLimited)
    );
  }

  /**
   * Fetch a wtr-lab page or JSON route whose failure leaves nothing to parse:
   * a challenge gets the WebView hint, any other failed response a plain
   * error naming the status and URL.
   */
  async fetchSite(url: string, init?: FetchInit): Promise<Response> {
    this.assertNotCoolingDown();
    const res = await fetchApi(url, init);
    this.assertNotChallenged(res);
    if (!res.ok) {
      throw Object.assign(
        new Error(`Request failed (HTTP ${res.status}): ${url}`),
        { status: res.status },
      );
    }
    return res;
  }

  /**
   * Resolve the chapter payload.
   *
   * The reader API used to carry the body inline at data.data. It now returns
   * an envelope with a `content_url` pointing at the real payload, whose inner
   * shape (body / glossary_data / model) is unchanged. Handle both so the
   * plugin works whichever the server returns.
   */
  async resolveChapterContent(
    parsed: ReaderResponse,
    cookie: string,
  ): Promise<ChapterContent | null> {
    const inline = parsed?.data?.data;
    if (inline && inline.body !== undefined) return inline;

    const contentUrl = parsed?.content_url;
    if (!contentUrl) return null;

    const url = /^https?:\/\//i.test(contentUrl)
      ? contentUrl
      : this.site.replace(/\/$/, '') + contentUrl;

    // Only ever send the session cookie to the source's own hosts. The server
    // controls content_url, and an absolute one could point anywhere.
    const hostOf = (value: string) =>
      (value.match(/^https?:\/\/([^/?#]+)/i)?.[1] || '').toLowerCase();
    const siteHost = hostOf(this.site);
    const targetHost = hostOf(url);
    const sameSite =
      !!siteHost &&
      (targetHost === siteHost || targetHost.endsWith('.' + siteHost));

    this.assertNotCoolingDown();
    const res = await fetchApi(url, {
      headers: {
        'Accept': 'application/json',
        ...(cookie && sameSite ? { Cookie: cookie } : {}),
      },
    });
    this.assertNotChallenged(res);
    const text = await res.text();
    try {
      return JSON.parse(text)?.data?.data ?? null;
    } catch (e) {
      return null;
    }
  }

  /** Only attempt the sign-in link once per app run: the links are single-use. */
  signInAttempted = false;

  /**
   * Visits the user's emailed sign-in link once. Any Set-Cookie it returns is
   * stored by Android's shared cookie jar, which every later request uses
   * automatically — unlike a Cookie header, which the jar overrides.
   *
   * @returns a short status line to show the user, or null if nothing was tried.
   */
  async ensureSignedIn(): Promise<string | null> {
    const raw = (storage.get<string>('signInUrl') || '').trim();
    if (!raw || this.signInAttempted) return null;
    this.signInAttempted = true;

    // A full URL must be wtr-lab's own; a bare token is accepted too.
    if (
      /^[a-z]+:\/\//i.test(raw) &&
      !/^https:\/\/([a-z0-9-]+\.)*wtr-lab\.com\//i.test(raw)
    ) {
      return 'Sign-in link ignored — it is not an https wtr-lab.com address.';
    }

    // The emailed link points at a PAGE whose JavaScript redeems the token.
    // Nothing runs that script here, so pull the token out and call the
    // redeem endpoint directly.
    let token = '';
    const fromQuery = raw.match(/[?&]token=([^&\s]+)/);
    if (fromQuery) {
      token = decodeURIComponent(fromQuery[1]);
    } else if (/^[A-Za-z0-9_.-]{16,}$/.test(raw)) {
      token = raw;
    }

    if (!token) {
      return 'Sign-in link ignored — no token found. Paste the whole link from the email (it contains "token=").';
    }

    const verifyUrl = `${this.site}api/auth/magic-link/verify?token=${encodeURIComponent(
      token,
    )}&callbackURL=/`;

    try {
      this.assertNotCoolingDown();
      const res = await fetchApi(verifyUrl, {
        headers: {
          'Accept': 'application/json,text/html,*/*',
          'Referer': this.site,
        },
      });
      this.assertNotChallenged(res);
      const landedOn = (res.url || '').replace(this.site, '/') || 'unknown';
      return `Sign-in: redeem token HTTP ${res.status}, ended at ${landedOn}`;
    } catch (e) {
      // A block applies to the chapter request too, so do not hide it in a note.
      if (this.isBlockError(e)) throw e;
      return `Sign-in failed: ${String(e)}`;
    }
  }

  /**
   * Asks wtr-lab who it thinks we are. This is the ground truth for whether a
   * session actually survived into the plugin's requests.
   */
  async checkSession(): Promise<string> {
    // The answer is the same for every chapter of a reading session, so ask
    // once in a while instead of before each chapter.
    const cached = this.sessionNote;
    if (cached && Date.now() - cached.at < SESSION_NOTE_TTL_MS) {
      return cached.note;
    }
    const note = await this.fetchSessionNote();
    // A failed check says nothing about the session, so ask again next time.
    if (!note.startsWith('session check failed')) {
      this.sessionNote = { note, at: Date.now() };
    }
    return note;
  }

  sessionNote: { note: string; at: number } | null = null;

  async fetchSessionNote(): Promise<string> {
    try {
      this.assertNotCoolingDown();
      const cookie = this.sessionCookie;
      const res = await fetchApi(`${this.site}api/auth/get-session`, {
        headers: {
          'Accept': 'application/json',
          ...(cookie ? { Cookie: cookie } : {}),
        },
      });
      this.assertNotChallenged(res);
      const text = await res.text();
      let body = null;
      try {
        body = JSON.parse(text);
      } catch (e) {
        body = null;
      }
      // wtr-lab nests this differently in places, so check the likely shapes.
      const user =
        body?.user ||
        body?.session?.user ||
        body?.data?.user ||
        body?.session?.session?.user;
      if (typeof user === 'string' && user) {
        return `signed in (${user})`;
      }
      if (user && typeof user === 'object') {
        const label =
          user.user_name ||
          user.name ||
          user.username ||
          user.email ||
          user.id ||
          '';
        return label ? `signed in as ${label}` : 'signed in';
      }
      return `NOT signed in (get-session HTTP ${res.status}: ${
        text
          .slice(0, 60)
          .replace(/<[^>]*>/g, ' ')
          .trim() || 'empty response'
      })`;
    } catch (e) {
      return `session check failed: ${String(e)}`;
    }
  }

  /** Translation modes to try, in order, based on plugin settings. */
  get translationModes(): string[] {
    const preferred = (storage.get<string>('preferredMode') || 'ai').trim();
    const custom = (storage.get<string>('customMode') || '').trim();
    const fallback = storage.get<boolean>('fallbackToWeb');

    const modes: string[] = [];
    if (preferred === 'custom') {
      if (custom) modes.push(custom);
    } else if (preferred) {
      modes.push(preferred);
    }

    // `false` means the user turned it off; `undefined` means never set, so default to on.
    if (fallback !== false && !modes.includes('web')) modes.push('web');
    if (modes.length === 0) modes.push('web');

    return modes;
  }

  get headers(): Record<string, string> {
    const headers: Record<string, string> = {
      baggage: this.baggage,
      'sentry-trace': this.trace,
    };
    if (this.sessionCookie) headers.Cookie = this.sessionCookie;
    return headers;
  }

  async popularNovels(
    page: number,
    {
      showLatestNovels,
      filters,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    let link = this.site + this.sourceLang + 'novel-list?';

    const params = new URLSearchParams();
    params.append('orderBy', filters.orderBy.value);
    params.append('order', filters.order.value);
    params.append('status', filters.status.value);
    params.append('release_status', filters.release_status.value);
    params.append('addition_age', filters.addition_age.value);
    params.append('page', page.toString());

    if (filters.search.value) {
      params.append('text', filters.search.value);
    }

    if (
      filters.genres.value?.include &&
      filters.genres.value.include.length > 0
    ) {
      params.append('gi', filters.genres.value.include.join(','));
      params.append('gc', filters.genre_operator.value);
    }
    if (
      filters.genres.value?.exclude &&
      filters.genres.value.exclude.length > 0
    ) {
      params.append('ge', filters.genres.value.exclude.join(','));
    }

    if (filters.tags.value?.include && filters.tags.value.include.length > 0) {
      params.append('ti', filters.tags.value.include.join(','));
      params.append('tc', filters.tag_operator.value);
    }
    if (filters.tags.value?.exclude && filters.tags.value.exclude.length > 0) {
      params.append('te', filters.tags.value.exclude.join(','));
    }

    if (filters.folders.value) {
      params.append('folders', filters.folders.value);
    }
    if (filters.library_exclude.value) {
      params.append('le', filters.library_exclude.value);
    }

    if (filters.min_chapters.value) {
      params.append('count_value', filters.min_chapters.value);
    }
    if (filters.min_rating.value) {
      params.append('minr', filters.min_rating.value);
    }
    if (filters.min_review_count.value) {
      params.append('minrc', filters.min_review_count.value);
    }

    if (showLatestNovels) {
      const response = await this.fetchSite(this.site + 'api/home/recent', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ page: page }),
      });

      const recentNovel: JsonNovel = await response.json();

      // Parse novels from JSON
      const novels: Plugin.NovelItem[] = recentNovel.data.map(
        (datum: Datum) => ({
          name: resolveTokens(datum.serie.data.title || datum.serie.slug || ''),
          cover: datum.serie.data.image,
          path:
            this.sourceLang +
              'serie-' +
              datum.serie.raw_id +
              '/' +
              datum.serie.slug || '',
        }),
      );

      return novels;
    } else {
      const finderPage = await this.fetchSite(
        this.site + 'en/novel-finder',
      ).then(res => res.text());
      const finderCheerio = parseHTML(finderPage);
      const nextData = finderCheerio('#__NEXT_DATA__').html();
      if (!nextData) {
        throw new Error('Could not find __NEXT_DATA__ on novel finder page');
      }
      const buildId = JSON.parse(nextData).buildId;

      link = `${this.site}_next/data/${buildId}/en/novel-finder.json?${params.toString()}`;

      const response = await this.fetchSite(link);
      const json = await response.json();
      const seenIds = new Set();

      const novels: Plugin.NovelItem[] = json.pageProps.series
        .filter((novel: Datum) => {
          if (seenIds.has(novel.raw_id)) {
            return false;
          }
          seenIds.add(novel.raw_id);
          return true;
        })
        .map((novel: Datum) => ({
          name: resolveTokens(novel.data.title),
          cover: novel.data.image,
          path: `${this.sourceLang}serie-${novel.raw_id}/${novel.slug}`,
        }));

      return novels;
    }
  }

  async fetchTokens() {
    // Missing tokens are not fatal, so only a challenge stops here.
    const res = await fetchApi(this.site + this.sourceLang);
    this.assertNotChallenged(res);
    const body = await res.text();
    const $ = parseHTML(body);

    this.baggage = $('meta[name="baggage"]').attr('content') ?? '';
    this.trace = $('meta[name="sentry-trace"]').attr('content') ?? '';
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const body = await this.fetchSite(this.site + novelPath).then(res =>
      res.text(),
    );
    const loadedCheerio = parseHTML(body);

    const baggage = loadedCheerio('meta[name="baggage"]').attr('content');
    const trace = loadedCheerio('meta[name="sentry-trace"
                                }
