# Life Admin

Josh's personal life-admin app: Today view (know now · do now · do next · waiting on me · happened · waiting on others), areas, search and health stats.

- **App**: a PWA served by GitHub Pages from this repo's root (`index.html`, `app.js`, `app.css`). No build step; libraries are vendored in `vendor/`.
- **Data**: Supabase project `life-admin` (Zurich). Row-level security limits all data to Josh's account.
- **Server code** (backup copy, deployed to Supabase Edge Functions):
  - `supabase/functions/life-admin-mcp`: the MCP server Claude uses.
  - `supabase/functions/stats`: health stats endpoint for the app (Intervals.icu → `daily_stats`).

Install: open the Pages URL in Safari → Share → Add to Home Screen (Mac: File → Add to Dock; Windows: Edge → Install app).
