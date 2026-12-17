# Notes for AI assistants and contributors

## Options the MCP server leaves out

The MCP server does not offer the Geekflare API's `proxyMode`, `skipCaptcha` and `stealth` options, to meet the requirements of AI clients such as Claude and ChatGPT. Do not add them back to any tool, and do not describe the tools as getting past blocks, CAPTCHAs or bot protection.

- Every client uses this same server, so this applies to all of them.
- `proxyCountry` stays, described only as fetching a page as a visitor in that country sees it (local prices, language, regional content).
- The REST API and the native SDKs keep these options. The README points users there.
- `withoutAntiBot()` in `src/index.ts` sends `proxyMode: "false"` as a string (unless a country is set; `/crawl/sync` rejects a boolean) and `skipCaptcha: false` on every call, because the API's defaults would otherwise turn them on. Keep it in place.

## AI-generated output

`webScrape` with `aiPrompt` and `search` with `groundedAnswer` return answers written by Google's Gemini 2.5 Flash-Lite. Listings and READMEs must say so and name the model. If the model changes, update the notice here and in `geekflare/geekflare-skills`.

## Commits

Do not add `Co-Authored-By: Claude` or "Generated with Claude Code" lines to commits or pull requests.
