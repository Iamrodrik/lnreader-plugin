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
  id = 'WTRLAB_WEB_ONLY';
  name = 'WTR-LAB Web Only';
  site = 'https://wtr-lab.com/';
  version = '1.0.0';
  icon = 'src/en/wtrlab/icon.png';
  sourceLang = 'en/';
  baggage = '';
  trace = '';

  pluginSettings = {
    sessionCookie: {
      value: '',
      label:
        'Session cookie (optional) — usually leave EMPTY. Only use if wtr-lab requires an existing session.',
      type: 'Text',
    },
    showModeNotice: {
      value: true,
      label: 'Show that Web translation was used at the top of each chapter',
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

  /** This build is deliberately locked to Web translation only. */
  get translationModes(): string[] {
    return ['web'];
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
    const trace = loadedCheerio('meta[name="sentry-trace"]').attr('content');

    if (baggage && trace) {
      this.baggage = baggage;
      this.trace = trace;
    } else if (!this.baggage || !this.trace) {
      await this.fetchTokens();
    }

    const nextDataElement = loadedCheerio('#__NEXT_DATA__');
    const nextDataText = nextDataElement.html();

    let rawId: number | null = null;
    let slug: string | null = null;
    let chapterCount = 0;

    const novel: Plugin.SourceNovel = {
      path: novelPath,
      name: resolveTokens(loadedCheerio('h1.text-uppercase').text()),
      summary: resolveTokens(loadedCheerio('.lead').text().trim()),
    };

    if (nextDataText) {
      try {
        const jsonData = JSON.parse(nextDataText);
        const serieData = jsonData?.props?.pageProps?.serie?.serie_data;

        // console.log('Parsed novel JSON data:', serieData);

        if (serieData) {
          novel.name = resolveTokens(serieData.data?.title || '');
          novel.cover = serieData.data?.image || '';
          novel.summary = resolveTokens(serieData.data?.description || '');
          novel.author = resolveTokens(serieData.data?.author || '');
          rawId = serieData.raw_id || null;
          slug = serieData.slug || null;

          switch (serieData.status) {
            case 0:
              novel.status = 'Ongoing';
              break;
            case 1:
              novel.status = 'Completed';
              break;
            default:
              novel.status = 'Unknown';
          }
        }
      } catch (error) {
        console.error('Failed to parse __NEXT_DATA__:', error);
      }
    }

    if (!novel.name) {
      novel.name = resolveTokens(
        loadedCheerio('h1.text-uppercase').text() ||
          loadedCheerio('h1.long-title').text() ||
          loadedCheerio('.title-wrap h1').text().trim(),
      );
    }

    if (!novel.cover) {
      novel.cover =
        loadedCheerio('.image-wrap img').attr('src') ||
        loadedCheerio('.img-wrap > img').attr('src');
    }

    if (!novel.summary) {
      novel.summary = resolveTokens(
        loadedCheerio('.description').text().trim() ||
          loadedCheerio('.desc-wrap .description').text().trim() ||
          loadedCheerio('.lead').text().trim(),
      );
    }

    // Genres and tags live in __NEXT_DATA__ as numeric ids, not in the page
    // markup. Tag names are served already resolved in pageProps.tags; genre
    // names appear only as the text of their chip links.
    const labels: string[] = [];

    if (nextDataText) {
      try {
        const tagData = JSON.parse(nextDataText);
        const pageProps = tagData?.props?.pageProps;
        const ids: number[] = pageProps?.serie?.serie_data?.genres || [];

        const genreNames = new Map<number, string>();
        loadedCheerio('a[href*="novel-list?genre="]').each((i, el) => {
          const href = loadedCheerio(el).attr('href') || '';
          const matched = href.match(/genre=(\d+)/);
          const name = loadedCheerio(el).text().trim();
          if (matched && name) genreNames.set(parseInt(matched[1], 10), name);
        });

        for (const id of ids) {
          const name = genreNames.get(id);
          if (name) {
            labels.push(name.charAt(0).toUpperCase() + name.slice(1));
          }
        }

        if (Array.isArray(pageProps?.tags)) {
          for (const tag of pageProps.tags) {
            const title = tag?.title && resolveTokens(String(tag.title).trim());
            if (title) labels.push(title);
          }
        }
      } catch (error) {
        console.error('Failed to read genres/tags from __NEXT_DATA__:', error);
      }
    }

    if (labels.length > 0) {
      novel.genres = labels
        .filter((label, index) => labels.indexOf(label) === index)
        .join(', ');
    }

    if (!novel.author) {
      novel.author =
        loa
