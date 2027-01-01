import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import { load as parseHTML } from 'cheerio';

const DEFAULT_COVER = '';

type $Root = ReturnType<typeof parseHTML>;
type RawChapter = { name: string; path: string; releaseTime?: string };

type InertiaTag = {
  name?: { ko?: string; en?: string } | string;
};

type InertiaPageData = {
  props?: {
    bodyTicket?: string;
    nextTicket?: string | null;
    pv?: string;
    series?: {
      id?: number;
      title?: string;
      description?: string;
      author?: string;
      thumbnail?: string | null;
      tags_string?: string;
      tags?: InertiaTag[];
      completed_at?: string | null;
      metadata?: {
        cover_src?: string;
        cover_url?: string;
        complete?: boolean;
      };
    };
    episode?: {
      id?: number;
      content_id?: number;
      title?: string;
    };
  };
};

type EpisodeBodyResponse = {
  body?:
    | string
    | {
        type?: string;
        html?: string;
        text?: string;
      };
  content?: string;
  html?: string;
  text?: string;
  data?: unknown;
};

const NAV_SLUGS = new Set([
  '일반소설',
  '성인소설',
  'BLGL',
  '완결소설',
  '번역소설',
  'bookmark',
  'signin',
  'signup',
  'live.html',
]);

class BookkorPlugin implements Plugin.PluginBase {
  id = 'bookkor';
  name = 'Bookkor (북코)';
  icon = 'src/korean/bookkor/icon.png';
  site = 'https://029.bookkor.com';
  version = '1.1.4';

  private activeOrigin = 'https://029.bookkor.com';

  filters = {
    category: {
      label: '카테고리',
      value: '/',
      options: [
        { label: '전체', value: '/' },
        { label: '일반소설', value: '/일반소설' },
        { label: '성인소설', value: '/성인소설' },
        { label: 'BL/GL', value: '/BLGL' },
        { label: '완결소설', value: '/완결소설' },
      ],
      type: FilterTypes.Picker,
    },
  } satisfies Filters;

  // ---------- helpers ----------

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private getOrigin(): string {
    return this.activeOrigin || this.site;
  }

  private syncOriginFromUrl(url?: string): void {
    if (!url) return;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        this.activeOrigin = parsed.origin;
      }
    } catch {
      // Ignore invalid or non-standard URLs
    }
  }

  private async fetchHtml(
    pathOrUrl: string,
    delayMs = 0,
  ): Promise<{ html: string; url: string }> {
    if (delayMs > 0) {
      await this.sleep(delayMs);
    }

    const target = /^https?:\/\//i.test(pathOrUrl)
      ? pathOrUrl
      : `${this.getOrigin()}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;

    const res = await fetchApi(target);
    const finalUrl = (res as { url?: string }).url || target;
    this.syncOriginFromUrl(finalUrl);
    const html = await res.text();
    return { html, url: finalUrl };
  }

  private toPath(href?: string): string {
    if (!href) return '';
    let h = href.trim();
    if (/^https?:\/\//i.test(h)) {
      try {
        const parsed = new URL(h);
        const current = new URL(this.getOrigin());
        const siteBase = new URL(this.site);
        if (
          parsed.hostname !== current.hostname &&
          parsed.hostname !== siteBase.hostname
        ) {
          return '';
        }
        h = `${parsed.pathname}${parsed.search}`;
      } catch {
        return '';
      }
    }
    return h.startsWith('/') ? h : '';
  }

  private novelPath(href?: string): string {
    const p = this.toPath(href);
    if (!/^\/[^/?#]+$/.test(p)) return '';
    let slug = p.slice(1);
    try {
      slug = decodeURIComponent(slug);
    } catch {
      // Keep raw slug if URI decoding fails
    }
    return NAV_SLUGS.has(slug) ? '' : p;
  }

  private absImg(src?: string): string {
    if (!src) return DEFAULT_COVER;
    const trimmed = src.trim();
    if (!trimmed) return DEFAULT_COVER;
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    if (trimmed.startsWith('//')) return `https:${trimmed}`;
    if (trimmed.startsWith('/')) return `${this.getOrigin()}${trimmed}`;
    return `${this.getOrigin()}/storage/${trimmed}`;
  }

  private extractInertiaPage(html: string): InertiaPageData | null {
    const $ = parseHTML(html);
    const rawJson =
      $('script[data-page="app"]').first().text() ||
      $('[data-page]').first().attr('data-page') ||
      '';

    if (!rawJson) return null;
    try {
      return JSON.parse(rawJson) as InertiaPageData;
    } catch {
      return null;
    }
  }

  private formatParagraphs(textOrHtml: string): string {
    const trimmed = textOrHtml.trim();
    if (!trimmed) return '';
    if (/<p[\s>]|<br/i.test(trimmed)) return trimmed;

    return trimmed
      .split(/\r?\n+/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => `<p>${line}</p>`)
      .join('');
  }

  private extractBodyFromResponse(
    data: EpisodeBodyResponse | string | null,
  ): string {
    if (!data) return '';
    if (typeof data === 'string') {
      return this.formatParagraphs(data);
    }

    if (typeof data.body === 'string') {
      return this.formatParagraphs(data.body);
    }

    if (data.body && typeof data.body === 'object') {
      const htmlOrText = data.body.html || data.body.text || '';
      if (htmlOrText) {
        return this.formatParagraphs(htmlOrText);
      }
    }

    const fallback = data.content || data.html || data.text || '';
    return fallback ? this.formatParagraphs(fallback) : '';
  }

  // ---------- list parsing ----------

  private parseList(html: string): Plugin.NovelItem[] {
    const $ = parseHTML(html);
    const map = new Map<string, Plugin.NovelItem>();

    $('a[href]').each((_, a) => {
      const $a = $(a);
      if ($a.closest('header, nav, footer').length) return;

      const path = this.novelPath($a.attr('href'));
      if (!path) return;

      const img = $a.find('img').first();
      const alt = (img.attr('alt') || '').trim();
      let name = alt && alt.toLowerCase() !== 'banner' ? alt : '';
      if (!name) {
        name = $a
          .find('h1,h2,h3,h4,h5,strong,[class*="title"]')
          .first()
          .text()
          .trim();
      }
      if (!name) {
        name = $a
          .text()
          .replace(/\s+/g, ' ')
          .trim()
          .split(/\s+(?:\d+H|완결|BL완결|\d+화|외전)/)[0]
          .trim();
      }

      const src =
        img.attr('data-src') || img.attr('data-lazy-src') || img.attr('src');
      const cover = src ? this.absImg(src) : '';

      const prev = map.get(path);
      if (prev) {
        if (!prev.name && name) prev.name = name;
        if ((!prev.cover || prev.cover === DEFAULT_COVER) && cover) {
          prev.cover = cover;
        }
      } else {
        map.set(path, { name, path, cover: cover || DEFAULT_COVER });
      }
    });

    return Array.from(map.values()).filter(n => n.name);
  }

  // ---------- popular / latest ----------

  async popularNovels(
    pageNo: number,
    { filters }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const category = (filters?.category?.value as string) || '/';
    const { html } = await this.fetchHtml(
      `${encodeURI(category)}?page=${pageNo}`,
    );
    return this.parseList(html);
  }

  // ---------- novel ----------

  private parseChapterPage($: $Root): RawChapter[] {
    const out: RawChapter[] = [];
    const seen = new Set<string>();

    $('a[href]').each((_, a) => {
      const $a = $(a);
      const path = this.toPath($a.attr('href'));

      // Dynamic routing validation rule checks deep links safely
      if (!path || path.split('/').length < 3 || seen.has(path)) return;

      const raw = $a.text().replace(/\s+/g, ' ').trim();
      if (!raw || /보기|이전|다음/.test(raw)) return;

      const name = raw.replace(/^(.+?화)\s+\d+$/, '$1');
      const date = /\d{4}-\d{2}-\d{2}/.exec($a.closest('li').text())?.[0];

      seen.add(path);
      out.push({
        name,
        path,
        releaseTime: date
          ? new Date(`${date}T00:00:00+09:00`).toISOString()
          : undefined,
      });
    });

    return out;
  }

  private extractGenresFromInertia(page: InertiaPageData | null): string {
    const series = page?.props?.series;
    if (!series) return '';

    const list: string[] = [];
    if (Array.isArray(series.tags)) {
      for (const tag of series.tags) {
        const ko =
          typeof tag?.name === 'object' ? tag.name?.ko : tag?.name || '';
        if (ko && !list.includes(ko.trim())) {
          list.push(ko.trim());
        }
      }
    }
    if (!list.length && series.tags_string) {
      for (const part of series.tags_string.split(',')) {
        const clean = part.trim();
        if (clean && !list.includes(clean)) list.push(clean);
      }
    }
    return list.join(', ');
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const { html } = await this.fetchHtml(novelPath);
    const $ = parseHTML(html);
    const inertia = this.extractInertiaPage(html);
    const series = inertia?.props?.series;

    const og = (p: string) =>
      ($(`meta[property="og:${p}"]`).attr('content') || '').trim();

    const name =
      series?.title?.trim() || $('h1').first().text().trim() || og('title');

    const rawCover =
      series?.metadata?.cover_src ||
      series?.metadata?.cover_url ||
      series?.thumbnail ||
      og('image') ||
      '';
    const cover = rawCover ? this.absImg(rawCover) : DEFAULT_COVER;

    const ogSummary = og('description').replace(/^.*?웹소설\.\s*/, '');
    let summary = series?.description?.trim() || ogSummary;
    if (!summary) {
      $('h1')
        .first()
        .parents('div')
        .eq(1)
        .find('p')
        .each((_, p) => {
          const t = $(p).text().trim();
          if (t.length > summary.length && !/별점/.test(t)) summary = t;
        });
    }

    let genres = this.extractGenresFromInertia(inertia);
    if (!genres) {
      const domGenres: string[] = [];
      $('a[href*="genre="], a[href*="tag="]').each((_, a) => {
        const t = $(a).text().replace(/^#/, '').trim();
        if (t && !domGenres.includes(t)) domGenres.push(t);
      });
      genres = domGenres.join(', ');
    }

    const info = $('h1').first().parents('div').eq(1).text();
    const status =
      series?.metadata?.complete ||
      Boolean(series?.completed_at) ||
      /완결/.test(info)
        ? NovelStatus.Completed
        : NovelStatus.Ongoing;

    // chapters (page 1 + every further page, sequentially paced)
    const chapters: RawChapter[] = this.parseChapterPage($);
    const seen = new Set(chapters.map(c => c.path));

    const total = parseInt(
      (/총\s*([\d,]+)\s*화/.exec($('body').text())?.[1] || '0').replace(
        /,/g,
        '',
      ),
      10,
    );
    let maxLinked = 1;
    $('a[href*="page="]').each((_, a) => {
      const m = /[?&]page=(\d+)/.exec($(a).attr('href') || '');
      if (m) maxLinked = Math.max(maxLinked, parseInt(m[1], 10));
    });

    const MAX_PAGE = 300;
    let page = 2;
    while (page <= MAX_PAGE && (seen.size < total || page <= maxLinked)) {
      let pageChapters: RawChapter[] = [];
      try {
        const res = await this.fetchHtml(`${novelPath}?page=${page}`, 500);
        pageChapters = this.parseChapterPage(parseHTML(res.html));
      } catch {
        break;
      }

      let added = 0;
      for (const ch of pageChapters) {
        if (!seen.has(ch.path)) {
          seen.add(ch.path);
          chapters.push(ch);
          added++;
        }
      }
      if (!added) break;
      page++;
    }

    chapters.reverse(); // site lists newest first -> app wants oldest first

    return {
      path: novelPath,
      name,
      cover,
      summary,
      genres,
      status,
      chapters: chapters.map((c, i) => ({ ...c, chapterNumber: i + 1 })),
    };
  }

  // ---------- chapter ----------

  private extractDomFallback($: $Root): string {
    const known = [
      '#novel-content',
      '.novel-content',
      '#chapter-content',
      '.chapter-content',
      '.viewer-text',
      '#viewer',
      '.viewer',
    ];

    for (const s of known) {
      const c = $(s).first();
      if (c.length && c.text().trim().length > 200) {
        c.find(
          'script, style, ins, iframe, noscript, nav, header, footer, form, button, select, a[href^="http"], img[alt="banner"]',
        ).remove();
        return this.formatParagraphs(c.html() || c.text());
      }
    }
    return '';
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const { html, url: resolvedUrl } = await this.fetchHtml(chapterPath);
    const inertia = this.extractInertiaPage(html);
    const episodeId = inertia?.props?.episode?.id;
    const bodyTicket = inertia?.props?.bodyTicket;

    if (episodeId && bodyTicket) {
      const origin = this.getOrigin();
      const res = await fetchApi(`${origin}/_eb/${episodeId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Origin: origin,
          Referer: resolvedUrl,
        },
        body: JSON.stringify({
          t: bodyTicket,
          p: '',
          f: '',
        }),
      });

      const data = (await res
        .json()
        .catch(() => null)) as EpisodeBodyResponse | null;
      const bodyHtml = this.extractBodyFromResponse(data);
      if (bodyHtml) {
        return bodyHtml;
      }
    }

    return this.extractDomFallback(parseHTML(html));
  }

  // ---------- search ----------

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const term = encodeURIComponent(searchTerm);
    const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();
    const wanted = norm(searchTerm);

    const candidates = [
      `/?q=${term}`,
      `/?search=${term}`,
      `/?keyword=${term}`,
      `/?s=${term}`,
      `/search?q=${term}`,
    ];

    for (const c of candidates) {
      try {
        const sep = c.includes('?') ? '&' : '?';
        const { html } = await this.fetchHtml(`${c}${sep}page=${pageNo}`, 300);
        const novels = this.parseList(html);
        if (novels.some(n => norm(n.name).includes(wanted))) return novels;
      } catch {
        // Try next search endpoint candidate
      }
    }
    return [];
  }
}

export default new BookkorPlugin();
