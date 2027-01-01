import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';
import { load as parseHTML } from 'cheerio';

const DEFAULT_COVER = '';

type $Root = ReturnType<typeof parseHTML>;

type RawChapter = {
  name: string;
  path: string;
  releaseTime?: string;
  chapterNumber?: number;
};

class BookkorPlugin implements Plugin.PluginBase {
  id = 'bookkor';
  name = 'Bookkor (북코)';
  icon = 'src/korean/bookkor/icon.png';
  site = 'https://029.bookkor.com';
  version = '1.1.2';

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

  // ----------------------------------------
  // Helpers
  // ----------------------------------------

  private async getHtml(path: string): Promise<string> {
    const url = /^https?:\/\//i.test(path)
      ? path
      : new URL(path, this.site).toString();

    const response = await fetchApi(url);

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${url}`);
    }

    return response.text();
  }

  private toPath(href?: string): string {
    if (!href) return '';

    try {
      const url = new URL(href, this.site);

      if (url.origin !== new URL(this.site).origin) {
        return '';
      }

      return url.pathname + url.search;
    } catch {
      return '';
    }
  }

  private absoluteUrl(path?: string): string {
    if (!path) return DEFAULT_COVER;

    try {
      return new URL(path, this.site).toString();
    } catch {
      return DEFAULT_COVER;
    }
  }

  private cleanText(value: string): string {
    return value.replace(/\s+/g, ' ').trim();
  }

  private getDate(value?: string): string | undefined {
    if (!value) return undefined;

    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const date = new Date(`${value}T00:00:00+09:00`);

      return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
    }

    const date = new Date(value);

    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }

  private getPageUrl(path: string, page: number): string {
    const url = new URL(path, this.site);

    url.searchParams.set('page', String(page));

    return url.pathname + url.search;
  }

  // ----------------------------------------
  // Popular novels
  // ----------------------------------------

  private parseList(html: string): Plugin.NovelItem[] {
    const $ = parseHTML(html);

    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();

    $('a.group[href]').each((_, element) => {
      const link = $(element);

      if (link.closest('header, nav, footer').length) {
        return;
      }

      const path = this.toPath(link.attr('href'));

      if (!path || seen.has(path)) return;

      const article = link.find('article').first();

      if (!article.length) return;

      const img = article.find('img').first();

      const name = this.cleanText(
        article.find('h3.tk-title').first().attr('title') ||
          article.find('h3.tk-title').first().text() ||
          img.attr('alt') ||
          '',
      );

      if (!name) return;

      const cover = this.absoluteUrl(
        img.attr('data-src') || img.attr('data-lazy-src') || img.attr('src'),
      );

      seen.add(path);

      novels.push({
        name,
        path,
        cover,
      });
    });

    return novels;
  }

  async popularNovels(
    pageNo: number,
    { filters }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const category = (filters?.category?.value as string) || '/';

    const url = new URL(category, this.site);
    url.searchParams.set('page', String(pageNo));

    const html = await this.getHtml(url.pathname + url.search);

    return this.parseList(html);
  }

  // ----------------------------------------
  // Chapter parsing
  // ----------------------------------------

  private parseChapterPage($: $Root): RawChapter[] {
    const chapters: RawChapter[] = [];

    $('a[data-ep]').each((_, element) => {
      const link = $(element);

      const path = this.toPath(link.attr('href'));

      if (!path) return;

      const name = this.cleanText(link.text());

      if (!name) return;

      const row = link.closest('li');

      // Date is the last span in each chapter row.
      const dateText = this.cleanText(row.children('span').last().text());

      const releaseTime = this.getDate(dateText);

      // Extract actual chapter number from title.
      const numberMatch = name.match(/(?:제\s*)?(\d+)\s*화/i);

      chapters.push({
        name,
        path,
        releaseTime,
        chapterNumber: numberMatch ? parseInt(numberMatch[1], 10) : undefined,
      });
    });

    return chapters;
  }

  private getMaxChapterPage($: $Root): number {
    let maxPage = 1;

    $('nav[aria-label="회차 목록"] a[href]').each((_, element) => {
      const href = $(element).attr('href') || '';

      const match = /[?&]page=(\d+)/.exec(href);

      if (match) {
        maxPage = Math.max(maxPage, parseInt(match[1], 10));
      }
    });

    return Math.min(maxPage, 300);
  }

  // ----------------------------------------
  // Novel details
  // ----------------------------------------

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const html = await this.getHtml(novelPath);
    const $ = parseHTML(html);

    // Title
    const name =
      this.cleanText(
        $('[data-testid="info-col"] h1').first().text() ||
          $('h1').first().text(),
      ) || 'Untitled';

    // Cover
    const cover = this.absoluteUrl(
      $('[data-testid="cover-img"]').attr('src') ||
        $('meta[property="og:image"]').attr('content'),
    );

    // Author
    const author = this.cleanText($('[data-testid="author"]').first().text());

    // Description
    const summary = this.cleanText(
      $('[data-testid="desc"]').first().text() ||
        $('meta[property="og:description"]').attr('content') ||
        '',
    );

    // Genres
    const genres: string[] = [];

    $('[data-testid="genre-row"] a').each((_, element) => {
      const genre = this.cleanText($(element).text());

      if (genre && !genres.includes(genre)) {
        genres.push(genre);
      }
    });

    // Additional tags
    $('[data-testid="info-col"] a[href*="tag="]').each((_, element) => {
      const tag = this.cleanText($(element).text().replace(/^#/, ''));

      if (tag && !genres.includes(tag)) {
        genres.push(tag);
      }
    });

    // Completion status
    const pageText = this.cleanText($('[data-testid="info-col"]').text());

    const status = /완결/.test(pageText)
      ? NovelStatus.Completed
      : NovelStatus.Ongoing;

    // ----------------------------------------
    // Chapters
    // ----------------------------------------

    const chapters: RawChapter[] = [];
    const seen = new Set<string>();

    const addChapters = (list: RawChapter[]) => {
      let added = 0;

      for (const chapter of list) {
        if (seen.has(chapter.path)) continue;

        seen.add(chapter.path);
        chapters.push(chapter);
        added++;
      }

      return added;
    };

    // Load every page, starting at page 1.
    const MAX_PAGE = 300;

    for (let page = 1; page <= MAX_PAGE; page++) {
      try {
        const pageUrl = this.getPageUrl(novelPath, page);
        const html = await this.getHtml(pageUrl);

        const pageDocument = parseHTML(html);
        const pageChapters = this.parseChapterPage(pageDocument);

        // A page without chapter entries means we've reached
        // the end of the chapter list.
        if (pageChapters.length === 0) {
          break;
        }

        addChapters(pageChapters);
      } catch (error) {
        // Nonexistent pages return 404.
        console.log(
          `[Bookkor] Finished chapter pagination at page ${page}`,
          error,
        );

        break;
      }
    }

    // Oldest chapters first.
    chapters.sort((a, b) => {
      if (a.chapterNumber !== undefined && b.chapterNumber !== undefined) {
        return a.chapterNumber - b.chapterNumber;
      }

      return 0;
    });

    return {
      path: novelPath,
      name,
      cover,
      author,
      genres: genres.join(', '),
      summary,
      status,

      chapters: chapters.map((chapter, index) => ({
        ...chapter,
        chapterNumber: chapter.chapterNumber ?? index + 1,
      })),
    };
  }

  // ----------------------------------------
  // Chapter content
  // ----------------------------------------

  private extractContent($: $Root): string {
    const selectors = [
      '.novel-reader-wrap article.novel-reader',
      'article.novel-reader',
      '.novel-reader',
    ];

    for (const selector of selectors) {
      const content = $(selector).first();

      if (!content.length) continue;

      const clone = content.clone();

      // Remove unwanted elements without removing
      // the actual reading paragraphs.
      clone
        .find(
          'script, style, iframe, noscript, button, form, nav, header, footer, ins',
        )
        .remove();

      // Preserve original paragraph HTML, including:
      // nv-say, nv-think, nv-q and other formatting.
      const html = clone.html()?.trim() || '';

      // Verify that actual readable text exists.
      const text = clone.text().replace(/\s+/g, ' ').trim();

      if (text.length >= 30) {
        return html;
      }
    }

    return '';
  }

  private async delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const MAX_ATTEMPTS = 5;
    const RETRY_DELAY = 1500;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const html = await this.getHtml(chapterPath);
        const $ = parseHTML(html);

        const content = this.extractContent($);

        if (content) {
          console.log(
            `[Bookkor] Chapter loaded successfully on attempt ${attempt}`,
          );

          return content;
        }

        console.log(
          `[Bookkor] Content not ready, attempt ${attempt}/${MAX_ATTEMPTS}`,
        );
      } catch (error) {
        console.warn(
          `[Bookkor] Chapter request failed, attempt ${attempt}`,
          error,
        );
      }

      if (attempt < MAX_ATTEMPTS) {
        await this.delay(RETRY_DELAY);
      }
    }

    console.error(
      '[Bookkor] Failed to load chapter after retries:',
      chapterPath,
    );

    return '';
  }

  // ----------------------------------------
  // Search
  // ----------------------------------------

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const term = encodeURIComponent(searchTerm);

    const candidates = [
      `/?q=${term}`,
      `/?search=${term}`,
      `/?keyword=${term}`,
      `/?s=${term}`,
      `/search?q=${term}`,
    ];

    for (const candidate of candidates) {
      try {
        const url = new URL(candidate, this.site);
        url.searchParams.set('page', String(pageNo));

        const html = await this.getHtml(url.pathname + url.search);

        const novels = this.parseList(html);

        if (novels.length) {
          return novels;
        }
      } catch {
        // Continue trying possible search endpoints.
      }
    }

    return [];
  }

  // ----------------------------------------
  // URL resolution
  // ----------------------------------------

  resolveUrl = (path: string) => {
    return this.absoluteUrl(path);
  };
}

export default new BookkorPlugin();
