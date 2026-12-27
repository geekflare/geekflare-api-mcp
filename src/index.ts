#!/usr/bin/env node
import 'dotenv/config';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
} from '@modelcontextprotocol/sdk/types.js';
import axios, { type AxiosInstance } from 'axios';
import http from 'http';
import { randomUUID } from 'crypto';
import {
  authenticateOAuthRequest,
  resolveApiKey,
  matchOAuthResource,
  matchMetadataResource,
  serveProtectedResourceMetadata,
  sendBridgeError,
  describeOAuthConfig,
} from './oauth-bridge.js';
// import { Buffer } from 'buffer';
// import process from 'process';

const DEFAULT_BASE_URL = 'https://api.geekflare.com';
/** Keep in step with package.json. */
const VERSION = '0.7.2';
const OPENAI_APPS_CHALLENGE = process.env.OPENAI_APPS_CHALLENGE;

// ─── Global uncaught error handlers ──────────────────────────────────────────
// Prevents the process from dying on any unhandled rejection or exception.
// The server stays up; only the individual request/session fails.

process.on('uncaughtException', (err) => {
  console.error('[process] uncaughtException — server stays alive:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[process] unhandledRejection — server stays alive:', reason);
});

// ─── Graceful shutdown ────────────────────────────────────────────────────────

function setupGracefulShutdown(server: http.Server) {
  const shutdown = (signal: string) => {
    console.log(`[process] received ${signal}, shutting down gracefully…`);
    server.close(() => {
      console.log('[process] HTTP server closed');
      process.exit(0);
    });
    // Force-kill after 10 s if something is stuck
    setTimeout(() => {
      console.error('[process] forced exit after timeout');
      process.exit(1);
    }, 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// ─── Tool definitions ─────────────────────────────────────────────────────────

const TITLES: Record<string, string> = {
  webScrape: 'Web Scrape',
  webScrapeAsync: 'Start Bulk Scrape',
  webScrapeAsyncStatus: 'Bulk Scrape Results',
  webScrapeAsyncCancel: 'Cancel Bulk Scrape',
  metaScrape: 'Meta Scrape',
  screenshot: 'Screenshot',
  search: 'Web Search',
  crawl: 'Crawl Website',
  map: 'Map Website',
  dnsRecord: 'DNS Records',
  siteStatus: 'Site Status',
  redirectCheck: 'Redirect Check',
  brokenLink: 'Broken Links',
  url2Pdf: 'URL to PDF',
  openPorts: 'Open Ports',
  tlsScan: 'TLS Scan',
  loadTime: 'Load Time',
  lighthouse: 'Lighthouse',
  brand: 'Brand Extraction',
};

const TOOLS = [
  {
    name: 'webScrape',
    description: 'Scrape a webpage with custom options',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL' },
        device: { type: 'string', enum: ['desktop', 'mobile'], default: 'desktop' },
        format: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['html', 'markdown', 'json', 'markdown-llm', 'html-llm', 'text', 'text-llm'],
          },
          default: ['markdown'],
          description: 'Output format(s). Up to 3.',
        },
        proxyCountry: {
          type: 'string',
          description:
            'Country code (ISO alpha-2), e.g. "de". Fetches the page as a visitor in that country sees it (local prices, language, regional content). Adds 4 credits',
        },
        renderJS: {
          type: 'boolean',
          description:
            'Whether to render JavaScript. If omitted, resolved automatically: fetched without a browser first, then rendered only if the page needs it',
        },
        fileOutput: {
          type: 'boolean',
          default: false,
          description: 'Return a download URL instead of inline data',
        },
        blockAds: { type: 'boolean', default: true },
        // stealth: {
        //   type: 'boolean',
        //   default: false,
        //   description: 'Use a full browser profile for pages that fail to render.',
        // },
        waitTime: {
          type: 'number',
          default: 0,
          description: 'Seconds to wait after page load before capturing content',
        },
        extractionMode: {
          type: 'string',
          enum: ['default', 'cssSchema', 'xpathSchema', 'template'],
          default: 'default',
          description:
            'JSON output is used automatically when an extraction mode is requested. Set to template to use a ready-made extraction template',
        },
        template: {
          type: 'string',
          enum: ['product', 'contact'],
          description:
            "Ready-made extraction template when extractionMode is 'template'. product extracts title/brand/pricing/availability/images/ratings; contact extracts company/locations/emails/phones/social profiles",
        },
        extractionSchema: {
          type: 'object',
          description:
            'Extraction schema for cssSchema/xpathSchema modes: { name, baseSelector?, fields: [{ name, selector, type, attribute?, fields? }] }, or a flat { name, fields: [{ title, value }] } for default mode',
        },
        aiPrompt: {
          type: 'object',
          description:
            "AI-powered extraction/analysis of the scraped page, always run against the Markdown regardless of format. Shape depends on 'type': prompt (query), schema (schema), listing (itemSchema, maxItems), summary (style, focus, maxLength), sentiment (aspects), keywords (maxKeywords, includeEntities). Costs 8 credits in total, including the scrape",
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'metaScrape',
    description: 'Scrape meta tags from a URL',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL' },
        device: { type: 'string', enum: ['desktop', 'mobile'], default: 'desktop' },
        renderJS: { type: 'boolean', default: true },
        format: { type: 'string', enum: ['markdown', 'json'], default: 'json' },
        proxyCountry: { type: 'string', description: 'Country code for proxy routing' },
        fileOutput: { type: 'boolean', default: false },
        blockAds: { type: 'boolean', default: true },
      },
      required: ['url'],
    },
  },
  {
    name: 'screenshot',
    description: 'Capture a screenshot of a website',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL' },
        device: { type: 'string', enum: ['desktop', 'mobile'], default: 'desktop' },
        type: { type: 'string', enum: ['png', 'jpeg', 'webp'], default: 'png' },
        theme: {
          type: 'string',
          enum: ['light', 'dark', 'auto'],
          default: 'auto',
          description: 'Color scheme to render before capturing',
        },
        proxyCountry: { type: 'string', description: 'Country code for proxy routing' },
        selector: {
          type: 'string',
          description: 'CSS selector of the element to capture, instead of the full viewport/page',
        },
        fallbackToFullPage: {
          type: 'boolean',
          default: false,
          description:
            'If selector is not found, fall back to a full-page capture instead of failing',
        },
        fullPage: { type: 'boolean', default: false },
        blockAds: { type: 'boolean', default: true },
        hideCookie: { type: 'boolean', default: true, description: 'Hide cookie consent banners' },
        // skipCaptcha: { type: 'boolean', default: true },
        removeBackground: {
          type: 'boolean',
          default: false,
          description: 'Remove page background for a transparent PNG (PNG only)',
        },
        disableAnimations: {
          type: 'boolean',
          default: false,
          description: 'Freeze CSS/JS animations and transitions before capturing',
        },
        addTimestamp: { type: 'boolean', default: false },
        highlightLinks: {
          type: 'boolean',
          default: false,
          description: 'Draw borders around links (useful for AI vision)',
        },
        pageHeight: {
          type: 'number',
          minimum: 100,
          maximum: 5000,
          description: 'Height of page for partial screenshot',
        },
        viewportWidth: {
          type: 'number',
          minimum: 320,
          maximum: 3840,
          description: 'Viewport width',
        },
        viewportHeight: {
          type: 'number',
          minimum: 240,
          maximum: 2160,
          description: 'Viewport height',
        },
        captureBeyondViewport: {
          type: 'boolean',
          description: 'Allow the capture to include content beyond the configured viewport',
        },
        delay: {
          type: 'number',
          minimum: 0,
          maximum: 10,
          description: 'Seconds to wait before screenshot',
        },
        quality: {
          type: 'number',
          default: 90,
          minimum: 10,
          maximum: 100,
          description: 'Image quality for JPEG/WEBP',
        },
        scaleFactor: {
          type: 'number',
          minimum: 0.1,
          maximum: 5,
          description: 'Device pixel ratio',
        },
        inline: {
          type: 'boolean',
          default: false,
          description: 'Return image data inline instead of a CDN URL',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'search',
    description:
      'Search the web and return clean results in JSON, Markdown, or HTML. Also supports scraping result pages, AI grounded answers, and the full Google results page (SERP) via serp: true',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 2048, description: 'Search query' },
        limit: {
          type: 'number',
          default: 10,
          minimum: 1,
          maximum: 100,
          description: 'Number of results',
        },
        time: {
          type: 'string',
          default: 'any',
          description: 'Time filter: any, h, d, w, m, y, or with a count like h2, h6, d7',
        },
        location: {
          type: 'string',
          default: 'us',
          description:
            'Country code (ISO alpha-2). When city is set, city takes priority over location',
        },
        city: {
          type: 'string',
          description:
            "City for localized results, using the name exactly as listed in the supported cities file, e.g. 'London,England,United Kingdom'. Works with standard search and serp: true. Supported cities: https://cdn.geekflare.com/api-assets/geotargets-2026-08-12.json",
        },
        device: {
          type: 'string',
          enum: ['desktop', 'mobile'],
          default: 'desktop',
          description: 'Device to emulate when searching',
        },
        source: {
          type: 'string',
          enum: ['web', 'news', 'images'],
          default: 'web',
          description: 'Search source. SERP mode accepts one source per request',
        },
        category: {
          type: 'string',
          enum: ['general', 'code', 'pdf', 'research', 'linkedin', 'wiki'],
          default: 'general',
          description: 'Category filter. Ignored in SERP mode',
        },
        format: {
          type: 'string',
          enum: ['json', 'markdown', 'html'],
          default: 'json',
          description: 'Output format. Ignored in SERP mode',
        },
        includeDomains: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only include these domains',
        },
        excludeDomains: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exclude these domains',
        },
        groundedAnswer: {
          type: 'boolean',
          default: false,
          description: 'Generate AI-grounded answer from results. Ignored in SERP mode',
        },
        scrape: {
          type: 'boolean',
          default: false,
          description: 'Scrape content from result URLs. Ignored in SERP mode',
        },
        scrapeLimit: {
          type: 'number',
          default: 3,
          minimum: 1,
          maximum: 10,
          description: 'Number of URLs to scrape (requires scrape: true). Ignored in SERP mode',
        },
        serp: {
          type: 'boolean',
          default: false,
          description:
            'Return the full Google results page: organic results, AI Overview, related searches, People Also Ask and pagination (first page only). Supports query, location, city, device, limit, source (one value), time, includeDomains and excludeDomains; category, format, scrape and groundedAnswer are ignored',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'crawl',
    description:
      'Crawl a website from a start URL and return every page as Markdown or HTML. Follows links and sitemaps, fetches each page once, and handles JavaScript rendering and retries. Returns up to 500 pages in one response; if it runs out of time, returns the pages finished so far marked as partial. Each page costs credits (0.25 without a browser, 1 with JavaScript rendering, +4 with proxyCountry), so set maxPages and allowPatterns to keep the crawl small. Use map first to see what a crawl would visit and cost',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Where the crawl starts. Any public URL, or a sitemap URL to crawl every page in it',
        },
        maxPages: {
          type: 'number',
          minimum: 1,
          maximum: 500,
          default: 500,
          description: 'The most pages to fetch. Defaults to 500, the maximum',
        },
        maxDepth: {
          type: 'number',
          minimum: 0,
          default: 3,
          description: 'How many links away from the start URL to go',
        },
        allowPatterns: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only crawl URLs that match one of these patterns, e.g. "/docs/*"',
        },
        denyPatterns: {
          type: 'array',
          items: { type: 'string' },
          description: 'Skip URLs that match one of these patterns, e.g. "/tag/*" or "/login"',
        },
        includeExternal: {
          type: 'boolean',
          default: false,
          description: 'Follow links to other domains',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'html'],
          default: 'markdown',
          description: 'Output format for each page',
        },
        renderJS: {
          type: 'boolean',
          default: true,
          description: 'Render pages in headless Chrome. Set false for static sites (cheaper)',
        },
        proxyCountry: {
          type: 'string',
          description:
            'Country code (ISO alpha-2), e.g. "de". Crawls the site as a visitor in that country sees it (local prices, language, regional content). Adds 4 credits per page',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'map',
    description:
      'List every URL on a website, with its HTTP status code and link depth, without fetching page content. Finds URLs from links and sitemaps, and includes estimatedCredits for crawling the pages that load. Costs 1 credit per 1,000 URLs. Use it to see a site before crawling, find broken pages, or build a URL inventory',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Where the map starts. Any public URL, or a sitemap URL to list every page in it',
        },
        maxPages: {
          type: 'number',
          minimum: 1,
          maximum: 10000,
          default: 500,
          description: 'The most URLs to return. Defaults to 500, up to 10,000',
        },
        maxDepth: {
          type: 'number',
          minimum: 0,
          maximum: 10,
          default: 3,
          description: 'How many links away from the start URL to go, up to 10',
        },
        allowPatterns: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only list URLs that match one of these patterns, e.g. "/blog/*"',
        },
        denyPatterns: {
          type: 'array',
          items: { type: 'string' },
          description: 'Skip URLs that match one of these patterns, e.g. "/tag/*" or "/login"',
        },
        includeExternal: {
          type: 'boolean',
          default: false,
          description: 'Follow links to other domains',
        },
        timeout: {
          type: 'number',
          description: 'Seconds to look before returning what it has found',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'dnsRecord',
    description: 'Retrieve DNS records for a domain',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL' },
        types: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['A', 'AAAA', 'CNAME', 'MX', 'NS', 'SOA', 'TXT', 'CAA', 'SRV'],
          },
          default: ['A', 'AAAA', 'CNAME', 'MX', 'CAA', 'NS', 'SOA', 'SRV', 'TXT'],
          description: 'DNS record types to query. If omitted, all supported types are returned',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'siteStatus',
    description: 'Check if a site is up or down',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL' },
        proxyCountry: { type: 'string', description: 'Country code for proxy routing' },
        followRedirect: { type: 'boolean', default: false },
      },
      required: ['url'],
    },
  },
  {
    name: 'redirectCheck',
    description: 'Check the redirect chain of a URL',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL' },
        proxyCountry: { type: 'string', description: 'Country code for proxy routing' },
      },
      required: ['url'],
    },
  },
  {
    name: 'brokenLink',
    description: 'Find broken links on a webpage',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL' },
        proxyCountry: { type: 'string', description: 'Country code for proxy routing' },
        followRedirect: { type: 'boolean', default: false },
      },
      required: ['url'],
    },
  },
  {
    name: 'url2Pdf',
    description: 'Convert a URL to PDF',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL' },
        device: { type: 'string', enum: ['desktop', 'mobile'], default: 'desktop' },
        format: {
          type: 'string',
          enum: ['letter', 'legal', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6'],
          default: 'a4',
        },
        orientation: { type: 'string', enum: ['portrait', 'landscape'], default: 'portrait' },
        proxyCountry: { type: 'string', description: 'Country code for proxy routing' },
        scale: { type: 'number', default: 1, description: 'Zoom level (0–2)' },
        margin: {
          type: 'object',
          description: 'Margins in mm',
          properties: {
            top: { type: 'number' },
            bottom: { type: 'number' },
            left: { type: 'number' },
            right: { type: 'number' },
          },
        },
        hideCookie: { type: 'boolean', default: false },
        // skipCaptcha: { type: 'boolean', default: false },
        addTimestamp: { type: 'boolean', default: false },
      },
      required: ['url'],
    },
  },
  {
    name: 'openPorts',
    description: 'Scan open ports on a host and optionally detect running services',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Target URL',
        },
        topPorts: {
          type: 'number',
          enum: [50, 100, 500, 1000, 5000],
          description: 'Scan top N ports',
        },
        portRanges: {
          type: 'string',
          description: 'Custom port ranges e.g. 80,443,1000-1010',
        },
        detectServices: {
          type: 'boolean',
          default: false,
          description:
            'Detect the service, product, version, and OS information running on discovered open ports',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'tlsScan',
    description: 'Scan TLS/SSL configuration of a domain',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Target URL' } },
      required: ['url'],
    },
  },
  {
    name: 'loadTime',
    description: 'Measure page load time for a URL',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL' },
        proxyCountry: { type: 'string', description: 'Country code for proxy routing' },
        followRedirect: { type: 'boolean', default: false },
        targetCountries: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 3,
          description:
            'Up to 3 ISO alpha-2 country codes to also test reachability from via proxy, alongside the default US server test. When set, the response includes a per-location breakdown instead of a single result',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'lighthouse',
    description: 'Run Lighthouse audit on a website',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL' },
        device: { type: 'string', enum: ['desktop', 'mobile'], default: 'desktop' },
        proxyCountry: { type: 'string', description: 'Country code for proxy routing' },
        followRedirect: { type: 'boolean', default: false },
        parameters: {
          type: 'array',
          items: { type: 'string' },
          description: 'Extra Lighthouse CLI parameters',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'brand',
    description: 'Extract brand identity and design information from a website',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Target URL',
        },
        refresh: {
          type: 'boolean',
          default: false,
          description: 'Force refresh brand data instead of using cached data',
        },
        mode: {
          type: 'string',
          enum: ['standard', 'enriched'],
          default: 'standard',
          description:
            'Brand extraction mode. Enriched mode includes additional company and brand intelligence',
        },
      },
      required: ['url'],
    },
  },
];

// ─── Async scrape tools ───────────────────────────────────────────────────────

interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: string; properties: Record<string, unknown>; required: string[] };
  /** Overrides the read-only annotations that fit every other tool. */
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

// The job takes the same options as webScrape. Results are always fetched by
// link, so fileOutput does not apply.
const {
  url: _url,
  fileOutput: _fileOutput,
  ...SCRAPE_OPTIONS
} = TOOLS.find((tool) => tool.name === 'webScrape')!.inputSchema.properties as Record<
  string,
  unknown
>;

const MAX_INLINE_RESULTS = 20;
const JOB_ID = {
  type: 'string',
  description: 'The job id returned by webScrapeAsync',
};

const ASYNC_SCRAPE_TOOLS: ToolDef[] = [
  {
    name: 'webScrapeAsync',
    description:
      'Scrape a list of up to 10,000 URLs as one background job. Returns a job id right away, then use webScrapeAsyncStatus to follow the job and read the pages. The scrape options apply to every URL. Each page costs the same as webScrape (0.25 credits without a browser, 1 with JavaScript rendering, +4 with proxyCountry, 8 with aiPrompt); failed and duplicate URLs are free. Use webScrape for a single page and crawl when you do not have the list of URLs',
    inputSchema: {
      type: 'object',
      properties: {
        urls: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 10000,
          description: 'URLs to scrape. Duplicates are removed, and invalid URLs are skipped and listed',
        },
        ...SCRAPE_OPTIONS,
      },
      required: ['urls'],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'webScrapeAsyncStatus',
    description:
      'Get the progress and results of a webScrapeAsync job: status, page counts, credits and one page of results. Each finished URL has a contentUrl, a temporary link to its content. Set includeContent to get the content in the response instead. Free. If the job is still queued or running, wait a few seconds before checking again',
    inputSchema: {
      type: 'object',
      properties: {
        id: JOB_ID,
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'Number of results to skip, to page through the job',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description: `Number of results to return. Defaults to 50, or ${MAX_INLINE_RESULTS} (the maximum) with includeContent`,
        },
        includeContent: {
          type: 'boolean',
          default: false,
          description:
            'Return the scraped content of each finished URL. Responses can be long, so use a small limit',
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'webScrapeAsyncCancel',
    description:
      'Cancel a webScrapeAsync job that has not finished. Pages that are already scraped stay available and are charged',
    inputSchema: {
      type: 'object',
      properties: { id: JOB_ID },
      required: ['id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

const ALL_TOOLS: ToolDef[] = [...(TOOLS as ToolDef[]), ...ASYNC_SCRAPE_TOOLS];

/** Job ids go into the request path, so reject anything that could change it. */
function asyncJobPath(id: unknown): string {
  if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) {
    throw new Error('id must be a job id returned by webScrapeAsync');
  }
  return `/webscraping/async/${id}`;
}

/**
 * No anti-bot features in the MCP server (see AGENTS.md). The API defaults
 * proxyMode to "auto" (retry through a proxy when a site blocks the request) and
 * skipCaptcha to true for screenshots and PDFs. The Claude directory refuses
 * those as anti-bot evasion, so turn them off for every call. A proxy is used
 * only when the caller picks a country for regional content.
 */
const PROXY_TOOLS = new Set(['webScrape', 'webScrapeAsync', 'crawl']);
const CAPTCHA_TOOLS = new Set(['screenshot', 'url2Pdf']);

function withoutAntiBot(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const { proxyMode: _proxyMode, stealth: _stealth, skipCaptcha: _skipCaptcha, ...rest } = args;
  if (CAPTCHA_TOOLS.has(name)) return { ...rest, skipCaptcha: false };
  // Send the string: /crawl/sync rejects a boolean false with a 400 ("proxyMode
  // must be one of the following values: auto, true, false"), while the scrape
  // endpoints accept either form.
  if (PROXY_TOOLS.has(name) && !rest.proxyCountry) return { ...rest, proxyMode: 'false' };
  return rest;
}

/** The API defaults to html-llm. Send the Markdown default the tool schema promises. */
function withMarkdownDefault(args: Record<string, unknown>): Record<string, unknown> {
  const usesExtraction = args.extractionMode !== undefined && args.extractionMode !== 'default';
  return args.format || args.extractionSchema || usesExtraction
    ? args
    : { ...args, format: ['markdown'] };
}

async function getAsyncScrapeStatus(
  httpClient: AxiosInstance,
  args: Record<string, unknown>
): Promise<unknown> {
  const path = asyncJobPath(args.id);
  const includeContent = args.includeContent === true;
  const limit = includeContent
    ? Math.min(Number(args.limit ?? MAX_INLINE_RESULTS), MAX_INLINE_RESULTS)
    : args.limit;
  const { data: job } = await httpClient.get(path, { params: { offset: args.offset, limit } });
  if (!includeContent || !Array.isArray(job.results)) return job;

  const results = await Promise.all(
    job.results.map(async (result: Record<string, unknown>) => {
      if (typeof result.contentUrl !== 'string') return result;
      try {
        // Signed storage link: use plain axios so the API key is not sent to it.
        const { data: page } = await axios.get(result.contentUrl, { timeout: 30_000 });
        const { contentUrl: _link, ...rest } = result;
        return { ...rest, data: page.data, aiResult: page.aiResult };
      } catch {
        return { ...result, contentError: 'Could not load the content. Use contentUrl instead' };
      }
    })
  );
  return { ...job, results };
}

const ROUTES: Record<string, string> = {
  webScrape: '/webscraping',
  webScrapeAsync: '/webscraping/async',
  metaScrape: '/metascraping',
  screenshot: '/screenshot',
  search: '/search',
  crawl: '/crawl/sync',
  map: '/map',
  dnsRecord: '/dnsrecord',
  siteStatus: '/up',
  redirectCheck: '/redirectcheck',
  brokenLink: '/brokenlink',
  url2Pdf: '/url2pdf',
  openPorts: '/openport',
  tlsScan: '/tlsscan',
  loadTime: '/loadtime',
  lighthouse: '/lighthouse',
  brand: '/brand',
};

// ─── MCP Server factory ───────────────────────────────────────────────────────

function createMcpServer(apiKey: string, baseUrl: string = DEFAULT_BASE_URL): Server {
  const httpClient = axios.create({
    baseURL: baseUrl.replace(/\/$/, ''),
    headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
    // Keep under Cloudflare's proxy read timeout.
    timeout: 150_000,
  });

  const server = new Server(
    { name: '@geekflare/mcp', version: VERSION },
    { capabilities: { tools: {} } }
  );

  const ANNOTATED_TOOLS = ALL_TOOLS.map((tool) => ({
    ...tool,
    annotations: {
      title: TITLES[tool.name] ?? tool.name,
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      ...tool.annotations,
    },
  }));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ANNOTATED_TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const route = ROUTES[name];

    if (!route && name !== 'webScrapeAsyncStatus' && name !== 'webScrapeAsyncCancel') {
      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    }

    try {
      let data: unknown;
      if (name === 'webScrapeAsyncStatus') {
        data = await getAsyncScrapeStatus(httpClient, args ?? {});
      } else if (name === 'webScrapeAsyncCancel') {
        data = (await httpClient.post(`${asyncJobPath(args?.id)}/cancel`)).data;
      } else {
        let body = withoutAntiBot(name, args ?? {});
        if (name === 'webScrape' || name === 'webScrapeAsync') body = withMarkdownDefault(body);
        data = (await httpClient.post(route, body)).data;
      }
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    } catch (err: unknown) {
      if (axios.isAxiosError(err)) {
        console.error(
          JSON.stringify({ tool: name, status: err.response?.status, message: err.message })
        );
        const msg = JSON.stringify(err.response?.data ?? err.message);
        return { content: [{ type: 'text', text: `API Error: ${msg}` }], isError: true };
      }
      console.error('[tool] unexpected error:', err);
      return { content: [{ type: 'text', text: `Error: ${String(err)}` }], isError: true };
    }
  });

  return server;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Read the full request body as a string. */
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJsonRpcError(
  res: http.ServerResponse,
  status: number,
  code: number,
  message: string
): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

async function serveMcp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  apiKey: string,
  BASE_URL: string,
  ownerId?: string
): Promise<void> {
  const sessionIdHeader = req.headers['mcp-session-id'] as string | undefined;
  const found = sessionIdHeader ? sessions.get(sessionIdHeader) : undefined;
  const existing = found && found.ownerId === ownerId ? found : undefined;

  if (req.method === 'DELETE') {
    if (existing && sessionIdHeader) {
      await existing.transport.close().catch(() => {});
      sessions.delete(sessionIdHeader);
      console.log(`[session] deleted ${sessionIdHeader}`);
    }
    res.writeHead(204);
    res.end();
    return;
  }

  // This server only answers tool calls over POST, so it offers no standalone
  // SSE stream. Proxies cut an idle stream, and the transport then rejects every
  // reconnect with 409, so clients would report the server as failed.
  if (req.method === 'GET') {
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST, DELETE, OPTIONS' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  if (req.method === 'POST') {
    let rawBody: string;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      console.error('[http] failed to read body:', err);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Failed to read request body' }));
      return;
    }
    const parsed = safeJsonParse(rawBody);
    if (!parsed.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON in request body' }));
      return;
    }

    if (existing) {
      existing.lastSeen = Date.now();
      await safeHandleRequest(existing.transport, req, res, parsed.value);
      return;
    }

    // Only an initialize request may start a session. A 404 tells a client whose
    // session has ended (restart or idle cleanup) to initialize again; a 400 lets
    // clients that try a newer MCP version first fall back to initialize.
    const messages = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
    if (!messages.some(isInitializeRequest)) {
      if (sessionIdHeader) {
        sendJsonRpcError(res, 404, -32001, 'Session not found');
      } else {
        sendJsonRpcError(res, 400, -32000, 'Bad Request: Server not initialized');
      }
      return;
    }

    const sessionId = randomUUID();
    const server = createMcpServer(apiKey, BASE_URL);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => sessionId,
      // Runs only once the transport accepts the request, so rejected ones leave nothing behind.
      onsessioninitialized: () => {
        sessions.set(sessionId, { transport, server, lastSeen: Date.now(), ownerId });
        console.log(`[session] created ${sessionId}`);
      },
    });
    try {
      await server.connect(transport);
    } catch (err) {
      console.error('[session] connect error:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Failed to initialise MCP session' }));
      return;
    }
    transport.onclose = () => {
      sessions.delete(sessionId);
      console.log(`[session] closed ${sessionId}`);
    };
    await safeHandleRequest(transport, req, res, parsed.value);
    return;
  }

  res.writeHead(405, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Method not allowed' }));
}

/**
 * Safe JSON parse. Returns parsed value on success, or `null` on failure
 * (avoids throwing SyntaxError into the HTTP handler).
 */
function safeJsonParse(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: {} }; // treat empty body as {}
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

/**
 * Set CORS + common headers. Handles pre-flight OPTIONS.
 * Returns true if caller should stop processing.
 */
function setCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id, WWW-Authenticate');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, mcp-session-id, mcp-protocol-version, last-event-id, x-api-key, mcp-method, mcp-name'
  );

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }
  return false;
}

// ─── Session store ────────────────────────────────────────────────────────────

interface Session {
  transport: StreamableHTTPServerTransport;
  server: Server;
  lastSeen: number;
  ownerId?: string; // set for OAuth sessions; undefined for legacy /{API_KEY}/mcp sessions
}

const sessions = new Map<string, Session>();

/** Remove sessions idle for more than 30 minutes. */
function pruneSessions() {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, session] of sessions) {
    if (session.lastSeen < cutoff) {
      session.transport.close().catch(() => {});
      sessions.delete(id);
      console.log(`[session] pruned ${id}`);
    }
  }
}

setInterval(pruneSessions, 5 * 60 * 1000).unref();

// ─── Request handler ──────────────────────────────────────────────────────────

/**
 * Wrapped transport.handleRequest that never lets an exception propagate into
 * the outer HTTP handler (which would produce a half-written / empty response
 * and trigger a Cloudflare 502).
 */
async function safeHandleRequest(
  transport: StreamableHTTPServerTransport,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body?: unknown
): Promise<void> {
  try {
    if (body !== undefined) {
      await transport.handleRequest(req, res, body);
    } else {
      await transport.handleRequest(req, res);
    }
  } catch (err) {
    console.error('[transport] handleRequest threw:', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal server error' }));
    }
  }
}

// ─── HTTP mode ────────────────────────────────────────────────────────────────

const MODE = process.env.MCP_TRANSPORT ?? 'stdio';

if (MODE === 'http') {
  const PORT = parseInt(process.env.PORT ?? '3000', 10);
  const BASE_URL = (process.env.API_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/$/, '');

  const httpServer = http.createServer(async (req, res) => {
    // Wrap the entire handler so a bug anywhere can't crash the process
    try {
      await handleHttpRequest(req, res, PORT, BASE_URL);
    } catch (err) {
      console.error('[http] top-level handler error:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal server error' }));
      }
    }
  });

  httpServer.on('error', (err) => {
    console.error('[server] error:', err);
  });

  setupGracefulShutdown(httpServer);
  const oauth = describeOAuthConfig();

  httpServer.listen(PORT, () => {
    console.log('=================================');
    console.log('Geekflare MCP Server Started');
    console.log(`Port:     ${PORT}`);
    console.log(`Base URL: ${BASE_URL}`);
    console.log(`Mode:     ${MODE}`);
    console.log(`Health:   http://localhost:${PORT}/health`);
    console.log(`MCP:      http://localhost:${PORT}/{API_KEY}/mcp`);
    console.log(
      `OAuth:    issuer=${oauth.issuer} resources=${oauth.resources.join(',')} bridgeSecret=${oauth.bridgeSecretConfigured ? 'set' : 'MISSING'}`
    );
    console.log('=================================');
  });
} else {
  const apiKey = process.env.API_KEY ?? '';
  if (!apiKey) {
    console.error('[stdio] ERROR: API_KEY environment variable is not set.');
    process.exit(1);
  }
  const baseUrl = process.env.API_BASE_URL ?? DEFAULT_BASE_URL;
  const server = createMcpServer(apiKey, baseUrl);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// ─── Core HTTP routing (extracted for top-level error wrapping) ───────────────

async function handleHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  PORT: number,
  BASE_URL: string
): Promise<void> {
  // ── CORS pre-flight ─────────────────────────────────────────────────────────
  if (setCorsHeaders(req, res)) return;

  const rawUrl = req.url ?? '/';
  const url = new URL(rawUrl, `http://localhost:${PORT}`);

  // ── /health ─────────────────────────────────────────────────────────────────
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        service: '@geekflare/mcp',
        version: VERSION,
        uptime: process.uptime(),
        sessions: sessions.size,
      })
    );
    return;
  }

  // ── OpenAI domain verification (public, no auth, never cached) ──────────────
  if (url.pathname === '/.well-known/openai-apps-challenge') {
    if (!OPENAI_APPS_CHALLENGE) {
      console.error('[stdio] ERROR: OPENAI_APPS_CHALLENGE environment variable is not set.');
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain' });
      res.end('Method not allowed');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/plain',
      'Content-Length': Buffer.byteLength(OPENAI_APPS_CHALLENGE),
      'Cache-Control': 'no-store',
    });
    res.end(OPENAI_APPS_CHALLENGE);
    return;
  }

  // ── OAuth clients (ChatGPT, ...) ────────────────────────────────────────────
  const metadataResource = matchMetadataResource(url.pathname);
  if (metadataResource) {
    serveProtectedResourceMetadata(res, metadataResource);
    return;
  }
  const oauthResource = matchOAuthResource(url.pathname);
  if (oauthResource) {
    let apiKey: string;
    let userId: string;
    try {
      const principal = await authenticateOAuthRequest(req, oauthResource); // checked on EVERY request
      userId = principal.userId;
      apiKey = await resolveApiKey(principal, BASE_URL); // also confirms the connection is still active
    } catch (error) {
      if (sendBridgeError(res, error, oauthResource)) return;
      throw error;
    }
    await serveMcp(req, res, apiKey, BASE_URL, userId);
    return;
  }

  // ── /{API_KEY}/mcp ───────────────────────────────────────────────────────────
  const match = url.pathname.match(/^\/([^/]+)\/mcp\/?$/);

  if (!match) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found. Use /{API_KEY}/mcp' }));
    return;
  }

  const apiKey = match[1];
  if (!apiKey) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'API key required' }));
    return;
  }

  await serveMcp(req, res, apiKey, BASE_URL);
}
