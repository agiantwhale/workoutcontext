// Pure SEO head-tag builder — no imports, so it is unit-testable under
// node --test (see test/seo.test.ts). auth-handler's htmlResponse feeds
// every page through here.
//
// Indexing policy: pages are noindex by default. Only the public
// marketing pages (/, /features, /privacy, /tos) opt in with
// `indexable: true` plus a canonical path and a real meta description —
// login/settings/admin/onboard pages must never be indexed.

export interface SeoMeta {
  /** og:title / twitter:title. Defaults to the site tagline. */
  title?: string;
  /** Meta description + og/twitter description. */
  description?: string;
  image?: string;
  /** og:url. Defaults to the site root. */
  url?: string;
  /** Canonical path (e.g. "/features"). Only emitted when indexable. */
  canonicalPath?: string;
  /** Opt-in to indexing. Default false → robots noindex,nofollow. */
  indexable?: boolean;
  /** Emit the SoftwareApplication JSON-LD block (homepage only). */
  jsonLd?: boolean;
  /** FAQ entries → FAQPage JSON-LD. Text must match the visible page. */
  faq?: { question: string; answer: string }[];
}

export const SITE_URL = "https://workoutcontext.fit";

// NOTE: no Strava in marketing copy — the provider exists in code but is
// not enabled in prod (STRAVA_ENABLED unset, 0 users). Re-add only when
// it actually ships.
const DEFAULTS: Required<Pick<SeoMeta, "title" | "description" | "image" | "url">> = {
  title: "WorkoutContext — Intervals.icu & Hevy MCP Server for Claude & ChatGPT",
  description:
    "Free, open-source hosted MCP server connecting Claude, ChatGPT, and Gemini to Intervals.icu, Hevy, Withings, and Oura. No install, no API key — sign in and your AI assistant can read your training and write structured workouts to your watch.",
  image: `${SITE_URL}/og-image.png`,
  url: SITE_URL,
};

function escapeAttr(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const SOFTWARE_APPLICATION_JSON_LD = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "WorkoutContext",
  url: SITE_URL,
  applicationCategory: "HealthApplication",
  operatingSystem: "Web",
  description: DEFAULTS.description,
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
  license: "https://opensource.org/licenses/MIT",
  sameAs: ["https://github.com/agiantwhale/workoutcontext"],
};

export function seoHeadTags(meta: SeoMeta = {}): string {
  const title = meta.title ?? DEFAULTS.title;
  const description = meta.description ?? DEFAULTS.description;
  const image = meta.image ?? DEFAULTS.image;
  const url = meta.url ?? DEFAULTS.url;
  const lines = [
    `<meta name="description" content="${escapeAttr(description)}">`,
    meta.indexable
      ? `<meta name="robots" content="index,follow">`
      : `<meta name="robots" content="noindex,nofollow">`,
  ];
  if (meta.indexable && meta.canonicalPath) {
    lines.push(
      `<link rel="canonical" href="${escapeAttr(SITE_URL + meta.canonicalPath)}">`,
    );
  }
  lines.push(
    `<meta property="og:title" content="${escapeAttr(title)}">`,
    `<meta property="og:description" content="${escapeAttr(description)}">`,
    `<meta property="og:image" content="${escapeAttr(image)}">`,
    `<meta property="og:url" content="${escapeAttr(url)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="WorkoutContext.fit">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${escapeAttr(title)}">`,
    `<meta name="twitter:description" content="${escapeAttr(description)}">`,
    `<meta name="twitter:image" content="${escapeAttr(image)}">`,
  );
  if (meta.jsonLd) {
    // Static object, no user input — safe to inline. Escape "</" so the
    // JSON can never terminate the script element early.
    const json = JSON.stringify(SOFTWARE_APPLICATION_JSON_LD).replaceAll(
      "</",
      "<\\/",
    );
    lines.push(`<script type="application/ld+json">${json}</script>`);
  }
  if (meta.faq?.length) {
    const faqJson = JSON.stringify({
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: meta.faq.map((f) => ({
        "@type": "Question",
        name: f.question,
        acceptedAnswer: { "@type": "Answer", text: f.answer },
      })),
    }).replaceAll("</", "<\\/");
    lines.push(`<script type="application/ld+json">${faqJson}</script>`);
  }
  return lines.join("\n     ");
}
