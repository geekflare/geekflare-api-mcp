# Notes for AI assistants and contributors

## No anti-bot features in the MCP server

Do not add, re-enable or advertise any of these in an MCP tool, its description, the README, or `server.json`:

- `proxyMode`, or any automatic retry through a proxy when a site blocks the request
- CAPTCHA solving or bypass (`skipCaptcha`), stealth browsing (`stealth`), or proxy rotation
- Wording such as "bypass", "anti-bot", "unblock" or "get past blocks"

**Why:** the Claude plugin directory refused the Geekflare listing (December 2026) with the blocking finding "Anti-bot evasion offered as a feature". Every client (Claude, ChatGPT, Cursor and the rest) uses this same server, so the rule applies to all of them. Keeping a separate server per client is not practical.

**What stays:** `proxyCountry`, described only as fetching a page as a visitor in that country sees it (local prices, language, regional content). The REST API keeps `proxyMode`, `skipCaptcha` and `stealth`; this is about the MCP server only.

**How it is enforced:** `withoutAntiBot()` in `src/index.ts` drops those options from every call and sends `proxyMode: false` (unless a country is set) and `skipCaptcha: false`, because the API's defaults would otherwise turn them on. Keep it in place.

## AI-generated output

`webScrape` with `aiPrompt` and `search` with `groundedAnswer` return answers written by Google's Gemini 2.5 Flash-Lite. Any listing or README must say so and name the model. If the model changes, update the notice in this repo and in `geekflare/geekflare-skills`.

## Attribution

Do not add `Co-Authored-By: Claude` or "Generated with Claude Code" lines to commits or pull requests in Geekflare repositories.
