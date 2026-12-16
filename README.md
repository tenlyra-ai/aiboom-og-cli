# aiboom-og-cli

Generate crisp, studio **2K OpenGraph (`1200×630`)** social cards and blog hero covers in **1 terminal command** or **GitHub Action** step — zero runtime npm dependencies, upfront server credit quotes, hard `--max-credits` caps, and **100% auto-refund** on failed upstream renders.

> Powered by [aiboom.ai](https://aiboom.ai) — 59 AI models, $9/mo Wholesale Club (60–80% cheaper than Higgsfield & Runway), eternal USD wallet, 100% auto-refund, 45 free credits.

---

## Why `aiboom-og-cli`?

- **Zero runtime dependencies** — pure Node.js 20+ native `fetch`, `node:fs`, `node:crypto`, and `node:url`. Installs via `npx aiboom-og` in under a second with zero supply-chain bloat.
- **6 curated web-dev presets** — `dark-obsidian`, `light-editorial`, `neon-saas`, `gradient-glass`, `brutalist-mono`, and `cyber-tokyo`.
- **Spend safety built in** — every `generate` call fetches a server quote first (`POST /api/v1/quotes`), cross-checks the response against the `quoteToken` payload, fails closed on non-image models, enforces `--max-credits` on both client and server (`POST /api/v1/generations`), and supports `--dry-run` (`0` credits spent, non-zero exit if over budget).
- **Hardened for CI & local use** — HTTPS-only `https://aiboom.ai` origin, zero redirect forwarding on Bearer API requests, IP-pinned DNS SSRF checks on image downloads via Node's `https.request` custom `lookup`, PNG/JPEG/WebP magic-byte verification, atomic writes (`O_CREAT | O_EXCL | O_NOFOLLOW` + `fsync` + `rename`), and automatic `AIBOOM_API_KEY` + workflow-command sanitization in all logs.

---

## Quick Start

### 1. Get your free `AIBOOM_API_KEY`

1. Sign in at **[https://aiboom.ai](https://aiboom.ai)** (45 free credits included after sign-in).
2. Open **Account → MCP / API** and create a personal `mcp_` Bearer token with **Read + Generate** scope.
3. Export it in your shell or add it as a GitHub Actions secret:

```bash
export AIBOOM_API_KEY="mcp_your_personal_token"
```

### 2. Preview cost with `--dry-run` (0 credits spent)

```bash
npx aiboom-og generate \
  --title "Shipping Edge AI at 60 FPS" \
  --subtitle "Architecture notes from our 2026 launch" \
  --brand "acme.dev" \
  --preset dark-obsidian \
  --out public/og.png \
  --max-credits 30 \
  --dry-run
```

### 3. Generate your 2K OpenGraph image

```bash
npx aiboom-og generate \
  --title "Shipping Edge AI at 60 FPS" \
  --subtitle "Architecture notes from our 2026 launch" \
  --brand "acme.dev" \
  --preset dark-obsidian \
  --out public/og.png \
  --max-credits 30
```

---

## CLI Commands

| Command | REST API v1 Endpoint | Cost | Description |
| --- | --- | --- | --- |
| `aiboom-og presets` | Offline | `0` | List all 6 built-in OpenGraph aesthetic presets. |
| `aiboom-og ping` | `GET /api/v1/ping` | `0` | Verify `AIBOOM_API_KEY` validity and token scopes. |
| `aiboom-og models [--category image]` | `GET /api/v1/models` | `0` | List live AI models and current credit prices. |
| `aiboom-og quote [--model nano_banana_3]` | `POST /api/v1/quotes` | `0` | Fetch exact server quote + signed single-use `quoteToken`. |
| `aiboom-og generate --title "..." --out public/og.png` | `quotes` → `generations` → poll | Quoted | Quote, generate, verify magic bytes, and write atomically. |

Add `--json` to any command for machine-readable output.

---

## Built-in Presets

| Preset | Look & Feel | Best For |
| --- | --- | --- |
| `dark-obsidian` | Matte `#09090B` canvas, subtle architectural grid, silver rim light | Devtools, Vercel/Linear-style SaaS launches |
| `light-editorial` | Pure `#FFFFFF` gallery surface, Swiss typography, soft daylight depth | Engineering blogs, Apple/Stripe-style docs |
| `neon-saas` | Midnight indigo with luminous cyan & violet radial glow | AI product launches & changelogs |
| `gradient-glass` | Frosted translucent glass planes over silky mesh gradients | Feature drops & release announcements |
| `brutalist-mono` | High-contrast monochrome black/white Swiss grid & halftone texture | Technical manifestos & open-source repos |
| `cyber-tokyo` | Wet-neon Tokyo reflections, electric magenta & cyan bokeh | Game-dev, 3D, and creative-coding posts |

---

## Framework Copy-Paste Examples

### Next.js App Router (`app/layout.tsx`)

Generate once (or in CI) into `public/og.png`, then wire `metadata`:

```bash
npx aiboom-og generate \
  --title "Next.js 16 Performance Playbook" \
  --brand "acme.dev" \
  --preset light-editorial \
  --out public/og.png \
  --max-credits 30
```

```tsx
// app/layout.tsx
import type { Metadata } from "next";

export const metadata: Metadata = {
  metadataBase: new URL("https://acme.dev"),
  title: "Next.js 16 Performance Playbook",
  description: "Practical latency and caching patterns for production App Router apps.",
  openGraph: {
    images: [{ url: "/og.png", width: 1200, height: 630, alt: "Next.js 16 Performance Playbook" }],
  },
  twitter: {
    card: "summary_large_image",
    images: ["/og.png"],
  },
};
```

### Astro (`src/layouts/BlogPost.astro`)

Generate per-post covers in `public/og/<slug>.png` (add `--no-text` if you overlay CSS/HTML text):

```bash
npx aiboom-og generate \
  --title "Zero-JS Content Islands in Astro" \
  --preset gradient-glass \
  --out public/og/astro-islands.png \
  --max-credits 30
```

```astro
---
const { title, description, slug } = Astro.props;
const ogUrl = new URL(`/og/${slug}.png`, Astro.site);
---
<head>
  <meta property="og:title" content={title} />
  <meta property="og:description" content={description} />
  <meta property="og:image" content={ogUrl} />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:image" content={ogUrl} />
</head>
```

### GitHub Actions (`uses: tenlyra-ai/aiboom-og-cli@v1`)

Automatically generate OpenGraph images in CI whenever a blog post or release changes:

```yaml
name: Generate OpenGraph Cover

on:
  workflow_dispatch:
    inputs:
      title:
        description: "Post title"
        required: true
      slug:
        description: "Output filename slug"
        required: true

jobs:
  og:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Generate 2K OpenGraph image
        id: og
        uses: tenlyra-ai/aiboom-og-cli@v1
        env:
          AIBOOM_API_KEY: ${{ secrets.AIBOOM_API_KEY }}
        with:
          title: ${{ inputs.title }}
          brand: "acme.dev"
          preset: "dark-obsidian"
          out: "public/og/${{ inputs.slug }}.png"
          max-credits: "30"
          # Set dry-run: "true" to verify quote with 0 credits spent

      - name: Print summary
        env:
          OG_OUT_PATH: ${{ steps.og.outputs.out-path }}
          OG_CREDITS: ${{ steps.og.outputs.credits }}
          OG_JOB_ID: ${{ steps.og.outputs.job-id }}
        run: echo "Saved ${OG_OUT_PATH} (${OG_CREDITS} credits, job ${OG_JOB_ID})"
```

---

## Security Model

- **Trusted HTTPS API origin:** Defaults to `https://aiboom.ai`. Rejects plain HTTP, non-443 ports, embedded URL credentials, and untrusted hosts so `AIBOOM_API_KEY` cannot be exfiltrated.
- **No Bearer redirect leakage:** All `/api/v1/*` requests run with `redirect: "manual"` and immediately abort on any `3xx` response.
- **IP-pinned SSRF-safe media downloads:** Image downloads omit `Authorization` headers, validate public HTTPS URLs, resolve DNS once inside a custom `https.request` `lookup` callback that pins the validated public IP directly on the TCP socket (preventing DNS rebinding TOCTOU and blocking RFC 1918 / loopback / CGNAT / link-local / metadata / non-global IPv6 ranges), cap downloads at 25 MiB, and verify PNG/JPEG/WebP magic bytes before touching disk.
- **Fail-closed spend & recovery guards:** `generate` requires an explicit `image` model quote (`kind === "image"`), cross-checks quote fields against the `quoteToken` payload, enforces `--max-credits` both locally and server-side (`POST /api/v1/generations`), exits non-zero in `--dry-run` when over cap, and preserves `jobId` + `creditsSpent` on any post-start failure so generated assets can always be recovered.
- **Safe atomic writes:** Output paths must use `.png`, `.jpg`, `.jpeg`, or `.webp`, stay inside the working directory by default (preventing path traversal and symlink escapes), and write via `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` + `fsync` + atomic `rename`.
- **Credential & CI log sanitization:** `AIBOOM_API_KEY`, `mcp_*` tokens, and `Bearer` headers are automatically scrubbed and newlines collapsed in all error messages and JSON error payloads to prevent secret leaks and GitHub Actions workflow-command injection.
- **Price-change protection:** If upstream server pricing changes between quote and start (`HTTP 409 price_changed`), the CLI aborts cleanly without spending credits so you never pay more than quoted. Pricing benchmarks live at [aiboom.ai/benchmark](https://aiboom.ai/benchmark).

---

## Development & Tests

```bash
npm test
```

Runs the full built-in `node --test` unit and local mock-HTTP integration test suite with zero external dependencies and zero network spend.

## License

[MIT](./LICENSE) — Copyright (c) 2026 [aiboom AI Studio](https://aiboom.ai).
