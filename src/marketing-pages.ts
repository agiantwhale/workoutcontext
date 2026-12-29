// Public SEO landing pages (Tier 2): one page per provider matching
// "<provider> MCP" search intent, a comparison page vs the official
// Intervals.icu MCP Connector, and the /tools catalog.
//
// Pure module: render functions return {title, body, seo} and
// auth-handler wraps them in htmlResponse. No imports except types and
// the generated tool catalog, so pages are unit-testable.
//
// Copy rules: no Strava (not enabled in prod — see seo.ts). Claims must
// match what the server actually does; tool counts come from the
// generated catalog, never hand-typed.

import type { SeoMeta } from "./seo.js";
// The tool catalog is passed in by auth-handler (generated module) so
// this file stays free of relative runtime imports and unit-testable
// under node --test.
export interface CatalogTool {
  name: string;
  description: string;
}

export interface MarketingPage {
  title: string;
  body: string;
  seo: SeoMeta;
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function toolCount(catalog: CatalogTool[], prefix: string): number {
  return catalog.filter((t) => t.name.startsWith(prefix)).length;
}

const MCP_URL = "https://workoutcontext.fit/mcp";

function topbar(): string {
  return `
    <header class="topbar">
      <a href="/" class="brand"><img src="/logo.svg" alt="" width="20" height="20" class="logo-icon">WorkoutContext</a>
      <div class="topbar-actions"><a href="/login">Sign in</a></div>
    </header>`;
}

function setupBlock(providerLabel: string): string {
  return `
    <h2>Setup (2 minutes, nothing to install)</h2>
    <ol>
      <li>Add this URL to your AI client as a custom connector / MCP server:
        <pre>${MCP_URL}</pre></li>
      <li>On first use, your client opens a browser tab where you sign in and connect ${providerLabel}.</li>
      <li>Ask your assistant about your training. That's it — no API key to paste into a config file, no local server to keep running.</li>
    </ol>
    <p class="muted">Works with Claude.ai, Claude Desktop, ChatGPT, Gemini, and any MCP-capable client. Free and <a href="https://github.com/agiantwhale/workoutcontext" target="_blank" rel="noopener noreferrer">open-source (MIT)</a>.</p>`;
}

function faqBlock(faq: { question: string; answer: string }[]): string {
  const items = faq
    .map(
      (f) => `    <h3>${escapeHtml(f.question)}</h3>\n    <p>${escapeHtml(f.answer)}</p>`,
    )
    .join("\n");
  return `\n    <h2>FAQ</h2>\n${items}`;
}

function footerNav(): string {
  return `
    <p class="fineprint"><a href="/intervals-icu-mcp">Intervals.icu MCP</a> · <a href="/hevy-mcp">Hevy MCP</a> · <a href="/withings-mcp">Withings MCP</a> · <a href="/oura-mcp">Oura MCP</a> · <a href="/tools">All tools</a> · <a href="/compare/official-intervals-mcp">vs official Intervals MCP</a> · <a href="/privacy">Privacy</a> · <a href="/tos">Terms</a></p>`;
}

interface ProviderPageSpec {
  path: string;
  label: string;
  title: string;
  description: string;
  h1: string;
  intro: string;
  capabilities: string[];
  examples: string[];
  extra?: string;
  faq: { question: string; answer: string }[];
}

function providerPage(spec: ProviderPageSpec): MarketingPage {
  const caps = spec.capabilities.map((c) => `      <li>${c}</li>`).join("\n");
  const examples = spec.examples
    .map((e) => `      <li>“${escapeHtml(e)}”</li>`)
    .join("\n");
  const body = `${topbar()}
    <h1>${escapeHtml(spec.h1)}</h1>
    <p>${spec.intro}</p>
    <h2>What your assistant can do</h2>
    <ul>
${caps}
    </ul>
    <h2>Example prompts</h2>
    <ul>
${examples}
    </ul>
${spec.extra ?? ""}${setupBlock(spec.label)}${faqBlock(spec.faq)}${footerNav()}
  `;
  return {
    title: spec.title,
    body,
    seo: {
      indexable: true,
      canonicalPath: spec.path,
      url: `https://workoutcontext.fit${spec.path}`,
      title: `WorkoutContext — ${spec.title}`,
      description: spec.description,
      faq: spec.faq,
    },
  };
}

export function renderIntervalsMcpPage(catalog: CatalogTool[]): MarketingPage {
  const n = toolCount(catalog, "intervals_");
  return providerPage({
    path: "/intervals-icu-mcp",
    label: "Intervals.icu",
    title: "Intervals.icu MCP Server for Claude & ChatGPT",
    description: `Free hosted Intervals.icu MCP server: ${n} tools for activities, wellness, calendar, and structured workouts your AI assistant writes straight to your Garmin or Coros watch. No install, no API key.`,
    h1: "Intervals.icu MCP server — your training, in the conversation",
    intro: `WorkoutContext connects Claude, ChatGPT, or Gemini to your Intervals.icu account with <strong>${n} tools</strong> — reading activities, wellness, and fitness numbers, and writing structured workouts, events, and notes back to your calendar. It's hosted, so there's nothing to install and no API key in a config file: sign in with Intervals.icu and you're connected.`,
    capabilities: [
      "<strong>Read your training</strong> — activities with streams and intervals, wellness (HRV, resting HR, sleep, weight), sport settings, fitness/fatigue/form, power and pace curves, gear.",
      "<strong>Write structured workouts</strong> — as validated JSON with a patch operation for small edits, so intervals sync to your Garmin or Coros watch step-by-step. Zones and targets come from your own sport settings.",
      "<strong>Plan the calendar</strong> — create, move, and delete events, notes, and targets; bulk-create a whole training block in one call.",
      "<strong>Automatic interval labels</strong> — when an activity pairs with a planned workout, its intervals are labeled from the plan automatically, once, so your later edits are never overwritten.",
      "<strong>Gear auto-tagging</strong> — tag an arriving activity with the gear named in its planned workout (race shoes on race day, trainers on easy days).",
      "<strong>Coach access</strong> — if you coach other athletes on Intervals.icu, your assistant can read and plan for them too, within the access they've granted you.",
    ],
    examples: [
      "How did my threshold session go compared to the plan?",
      "Build next week: two easy runs, a 4×8min threshold at Z4 power, and a 16-mile long run on Sunday.",
      "My HRV has been dropping for three days — should I move tomorrow's workout?",
      "Label yesterday's intervals and tag the run with my race shoes.",
    ],
    extra: `
    <h2>How is this different from the official Intervals MCP Connector?</h2>
    <p>Intervals.icu ships its own official connector. WorkoutContext is the multi-provider alternative: the same conversation can also reach Hevy, Withings, and Oura, with built-in syncs between them, automatic interval labeling, and gear tagging. See the <a href="/compare/official-intervals-mcp">side-by-side comparison</a>.</p>`,
    faq: [
      {
        question: "Is the Intervals.icu MCP server free?",
        answer:
          "Yes. WorkoutContext is free and open-source (MIT). You sign in with your Intervals.icu account; no API key and no local installation are needed.",
      },
      {
        question: "Which AI assistants work with it?",
        answer:
          "Claude.ai, Claude Desktop, ChatGPT, Gemini, and any client that supports remote MCP servers. Add https://workoutcontext.fit/mcp as a custom connector.",
      },
      {
        question: "Can it write workouts to my watch?",
        answer:
          "Yes. Structured workouts written to your Intervals.icu calendar sync onward through Intervals.icu's own Garmin and Coros integrations, ready to execute step-by-step on the watch.",
      },
      {
        question: "What data is stored?",
        answer:
          "Only what's strictly necessary to keep the connection working. You can delete your account and all stored data at any time from /settings. See the privacy policy for details.",
      },
    ],
  });
}

export function renderHevyMcpPage(catalog: CatalogTool[]): MarketingPage {
  const n = toolCount(catalog, "hevy_");
  return providerPage({
    path: "/hevy-mcp",
    label: "Hevy",
    title: "Hevy MCP Server for Claude & ChatGPT",
    description: `Free hosted Hevy MCP server: ${n} tools so Claude or ChatGPT can read your strength history, build Hevy routines with real weights, and count lifts toward Intervals.icu training load.`,
    h1: "Hevy MCP server — strength training your assistant actually knows",
    intro: `WorkoutContext gives Claude, ChatGPT, or Gemini <strong>${n} Hevy tools</strong>: your workout history, routines, and exercise templates, readable and writable from the conversation. Plan a lifting block around your running, progress weights from your actual set history, and have finished sessions count toward Intervals.icu training load.`,
    capabilities: [
      "<strong>Read your lifting history</strong> — workouts with set-level detail (weight, reps, RPE), routines, exercise templates, body measurements.",
      "<strong>Build and edit routines</strong> — working weights informed by your recent sets, not guesses; schedule a routine onto your Intervals.icu calendar as a strength session with the full prescription rendered in.",
      "<strong>Pairs with Intervals.icu's native Hevy sync</strong> — connect Hevy in Intervals.icu (Settings → Connections) and finished sessions land there on their own; WorkoutContext reads both sides in one conversation.",
      "<strong>Strength load from RPE</strong> — opt-in: lifts that arrive without a training load get one from session-RPE (mean working-set RPE × duration ÷ 10), so strength counts in your fitness/fatigue numbers.",
      "<strong>One conversation for run + lift</strong> — connect Intervals.icu too and your assistant plans both against the same recovery data, instead of stacking a heavy leg day before your long run.",
    ],
    examples: [
      "What did I squat last week, and what should today's top set be?",
      "Build a 4-day upper/lower routine I can run alongside marathon training.",
      "I missed Tuesday's lift — reshuffle the week without touching Sunday's long run.",
      "How has my deadlift progressed over the last three months?",
    ],
    faq: [
      {
        question: "Do I need Hevy Pro?",
        answer:
          "Yes — Hevy's API, which WorkoutContext uses, requires a Hevy Pro subscription. WorkoutContext itself is free and open-source.",
      },
      {
        question: "How do I connect Hevy?",
        answer:
          "Add https://workoutcontext.fit/mcp to your AI client, sign in, then connect Hevy from the settings page with your Hevy API key. The key is stored server-side and never enters the LLM context.",
      },
      {
        question: "Can it sync Hevy workouts to Intervals.icu?",
        answer:
          "Intervals.icu syncs Hevy natively — connect Hevy under Settings → Connections there and finished sessions appear automatically, with set-level detail. WorkoutContext's own Hevy → Intervals.icu sync is deprecated and turns off January 31, 2027; if it's still on for you, migrate to the native integration and turn ours off to avoid duplicates.",
      },
      {
        question: "Which AI assistants work with it?",
        answer:
          "Claude.ai, Claude Desktop, ChatGPT, Gemini, and any client that supports remote MCP servers.",
      },
    ],
  });
}

export function renderWithingsMcpPage(catalog: CatalogTool[]): MarketingPage {
  const n = toolCount(catalog, "withings_");
  return providerPage({
    path: "/withings-mcp",
    label: "Withings",
    title: "Withings MCP Server for Claude & ChatGPT",
    description: `Free hosted Withings MCP server: ${n} read-only tools for weight, body composition, blood pressure, sleep, and activity — plus automatic sync of weigh-ins into Intervals.icu wellness.`,
    h1: "Withings MCP server — body data in the conversation",
    intro: `WorkoutContext connects Claude, ChatGPT, or Gemini to your Withings account with <strong>${n} read-only tools</strong>: weight and body composition, blood pressure, heart events, sleep, and activity. Ask about trends instead of squinting at charts — and let weigh-ins flow into your Intervals.icu wellness automatically.`,
    capabilities: [
      "<strong>Weight & body composition</strong> — readings and trends from your Withings scale, quotable in your units.",
      "<strong>Blood pressure & heart</strong> — BP readings, heart-rate events, and ECG recordings where your device supports them.",
      "<strong>Sleep & activity</strong> — sleep summaries, steps, and recorded workouts.",
      "<strong>Withings → Intervals.icu sync</strong> — opt-in: every weigh-in mirrors into Intervals.icu wellness in real time, so weight sits next to HRV, resting HR, and training load where your assistant plans from it.",
      "<strong>Withings → Hevy sync</strong> — opt-in: body measurements mirror into Hevy too, keeping your lifting app's numbers current without manual entry.",
    ],
    examples: [
      "What's my weight trend over the last 30 days?",
      "Has my body fat percentage changed since I started the build?",
      "Show my blood pressure readings from this month.",
      "Am I sleeping worse on weeks with two quality sessions?",
    ],
    faq: [
      {
        question: "Is the Withings connection read-only?",
        answer:
          "Yes. WorkoutContext only reads Withings data; it never writes back to your Withings account. The optional syncs write to Intervals.icu or Hevy, and only if you turn them on.",
      },
      {
        question: "How do I connect Withings?",
        answer:
          "Add https://workoutcontext.fit/mcp to your AI client, sign in, then connect Withings from the settings page via OAuth. No API key needed.",
      },
      {
        question: "Is it free?",
        answer:
          "Yes. WorkoutContext is free and open-source (MIT), and works with Claude, ChatGPT, Gemini, and any MCP-capable client.",
      },
    ],
  });
}

export function renderOuraMcpPage(catalog: CatalogTool[]): MarketingPage {
  const n = toolCount(catalog, "oura_");
  return providerPage({
    path: "/oura-mcp",
    label: "Oura",
    title: "Oura MCP Server for Claude & ChatGPT",
    description: `Free hosted Oura MCP server: ${n} read-only tools for readiness, sleep, HRV, SpO2, stress, and resilience — so your AI assistant plans training around your recovery.`,
    h1: "Oura MCP server — recovery data your assistant can act on",
    intro: `WorkoutContext connects Claude, ChatGPT, or Gemini to your Oura account with <strong>${n} read-only tools</strong>: readiness, sleep, HRV balance, SpO₂, stress, resilience, and more. Connect Intervals.icu alongside it and recovery stops being a score you glance at — it shapes the workout your assistant writes.`,
    capabilities: [
      "<strong>Readiness & sleep</strong> — daily scores with contributors (HRV balance, resting heart rate, body temperature, sleep balance, and more), plus sleep periods and recommended bedtime windows.",
      "<strong>Stress & resilience</strong> — daily stress summaries and resilience levels, in context with your training load.",
      "<strong>Cardiovascular signals</strong> — SpO₂, cardiovascular age estimates, VO₂ max estimates, and heart-rate samples.",
      "<strong>Activity & sessions</strong> — daily activity, logged workouts, guided sessions, tags, and rest-mode periods.",
      "<strong>Recovery-aware planning</strong> — with Intervals.icu connected in the same conversation, your assistant can soften, move, or confirm a session based on last night's numbers instead of a static plan.",
    ],
    examples: [
      "How recovered am I today, and should I still do intervals?",
      "Show my readiness trend for the last two weeks.",
      "Is my HRV trending down since the training block started?",
      "What time should I be in bed tonight?",
    ],
    faq: [
      {
        question: "Is the Oura connection read-only?",
        answer:
          "Yes. WorkoutContext only reads Oura data and never writes to your Oura account.",
      },
      {
        question: "How do I connect Oura?",
        answer:
          "Add https://workoutcontext.fit/mcp to your AI client, sign in, then connect Oura from the settings page via OAuth. No API key needed.",
      },
      {
        question: "Is it free?",
        answer:
          "Yes. WorkoutContext is free and open-source (MIT), and works with Claude, ChatGPT, Gemini, and any MCP-capable client.",
      },
    ],
  });
}

export function renderCompareOfficialPage(catalog: CatalogTool[]): MarketingPage {
  const intervalsTools = toolCount(catalog, "intervals_");
  const totalTools = catalog.length;
  const faq = [
    {
      question: "Should I use WorkoutContext or the official Intervals MCP Connector?",
      answer:
        "If you only use Intervals.icu and want the first-party option with coaching-rules notes, the official connector is a good fit. If you also lift with Hevy, weigh in with Withings, or wear an Oura ring — or you want automatic interval labeling, gear tagging, and strength load from RPE — WorkoutContext covers all of it in one connection, free.",
    },
    {
      question: "Can I connect both at the same time?",
      answer:
        "Yes. They're independent MCP servers; many athletes connect both and let the assistant pick. Just avoid running duplicate syncs (for example, Hevy sync in two places) or you'll get duplicated workouts.",
    },
    {
      question: "Is WorkoutContext affiliated with Intervals.icu?",
      answer:
        "No. WorkoutContext is an independent, open-source project that connects to Intervals.icu through its public API and OAuth, like other third-party tools.",
    },
  ];
  const rows: [string, string, string][] = [
    ["Price", "Free, open-source (MIT)", "Requires an Intervals.icu Supporter plan"],
    ["Providers", "Intervals.icu, Hevy, Withings, Oura in one connection", "Intervals.icu only"],
    ["Tools", `${totalTools} catalogued provider tools (${intervalsTools} for Intervals.icu)`, "65 tools at last count"],
    ["Structured workouts", "Validated JSON with patch edits; syncs to Garmin/Coros via Intervals.icu", "DSL workout text"],
    ["Automatic interval labels", "Yes — labeled from the paired plan on upload", "No"],
    ["Gear auto-tagging", "Yes — from the planned workout", "No"],
    ["Strength", "Hevy routines; load from session-RPE", "Native strength-set read/log/edit"],
    ["Cross-provider syncs", "Withings → Intervals/Hevy, real-time", "No"],
    ["Coaching-rules notes", "Bring your own (files/notes in your assistant)", "Built-in: rules stored in your Intervals library"],
    ["Coach access", "Yes — plan for athletes who've granted you access", "Yes — coaches' assistants supported"],
    ["Setup", "Hosted; sign in with Intervals.icu, no API key", "Hosted; OAuth, no API key"],
  ];
  const tableRows = rows
    .map(
      ([feature, wc, official]) =>
        `      <tr><td><strong>${escapeHtml(feature)}</strong></td><td>${escapeHtml(wc)}</td><td>${escapeHtml(official)}</td></tr>`,
    )
    .join("\n");
  const body = `${topbar()}
    <h1>WorkoutContext vs the official Intervals MCP Connector</h1>
    <p>Intervals.icu now ships its own official MCP connector, and it's good. WorkoutContext is the independent, multi-provider alternative. Here's the honest side-by-side so you can pick — or connect both.</p>
    <table>
      <thead><tr><th></th><th>WorkoutContext</th><th>Official Intervals MCP Connector</th></tr></thead>
      <tbody>
${tableRows}
      </tbody>
    </table>
    <h2>The short version</h2>
    <p><strong>Pick the official connector</strong> if Intervals.icu is your whole stack and you like the built-in coaching-rules library that every assistant you connect reads first.</p>
    <p><strong>Pick WorkoutContext</strong> if your training spans apps — Hevy for lifting, Withings for weigh-ins, Oura for recovery — and you want one conversation that sees all of it, with syncs and automations (interval labels, gear tags, strength load) running in the background. It's free, and the <a href="https://github.com/agiantwhale/workoutcontext" target="_blank" rel="noopener noreferrer">source is on GitHub</a> if you want to check exactly what it does with your data.</p>
${setupBlock("Intervals.icu")}${faqBlock(faq)}${footerNav()}
  `;
  return {
    title: "WorkoutContext vs Official Intervals MCP Connector",
    body,
    seo: {
      indexable: true,
      canonicalPath: "/compare/official-intervals-mcp",
      url: "https://workoutcontext.fit/compare/official-intervals-mcp",
      title: "WorkoutContext vs Official Intervals MCP Connector",
      description:
        "Honest comparison: free multi-provider WorkoutContext (Intervals.icu, Hevy, Withings, Oura, auto-labels, gear tagging) vs the official Intervals.icu MCP Connector (first-party, coaching-rules library, Supporter plan).",
      faq,
    },
  };
}

const PROVIDER_GROUPS: { prefix: string; label: string; path: string }[] = [
  { prefix: "intervals_", label: "Intervals.icu", path: "/intervals-icu-mcp" },
  { prefix: "hevy_", label: "Hevy", path: "/hevy-mcp" },
  { prefix: "withings_", label: "Withings", path: "/withings-mcp" },
  { prefix: "oura_", label: "Oura", path: "/oura-mcp" },
  { prefix: "workoutcontext_", label: "WorkoutContext", path: "/" },
];

export function renderToolsPage(catalog: CatalogTool[]): MarketingPage {
  const sections = PROVIDER_GROUPS.map((group) => {
    const tools = catalog.filter((t) => t.name.startsWith(group.prefix));
    if (!tools.length) return "";
    const items = tools
      .map(
        (t) =>
          `      <li><code>${escapeHtml(t.name)}</code> — ${escapeHtml(t.description)}</li>`,
      )
      .join("\n");
    return `
    <h2><a href="${group.path}">${group.label}</a> (${tools.length} tools)</h2>
    <ul>
${items}
    </ul>`;
  }).join("\n");
  const body = `${topbar()}
    <h1>All ${catalog.length} WorkoutContext MCP tools</h1>
    <p>Every provider tool your AI assistant gets when you connect <a href="/">WorkoutContext</a> — generated from the server's own tool registrations, so this list is always current. Tools appear per connected provider: connect Hevy and the Hevy tools show up; disconnect and they go away.</p>
${sections}
${setupBlock("your providers")}${footerNav()}
  `;
  return {
    title: `All ${catalog.length} MCP Tools — Intervals.icu, Hevy, Withings, Oura`,
    body,
    seo: {
      indexable: true,
      canonicalPath: "/tools",
      url: "https://workoutcontext.fit/tools",
      title: `WorkoutContext — All ${catalog.length} MCP Tools`,
      description: `Complete catalog of WorkoutContext's ${catalog.length} MCP tools for Intervals.icu, Hevy, Withings, and Oura, with descriptions. Free, hosted, open-source — connect Claude or ChatGPT in two minutes.`,
    },
  };
}

export const MARKETING_ROUTES: Record<string, (catalog: CatalogTool[]) => MarketingPage> = {
  "/intervals-icu-mcp": renderIntervalsMcpPage,
  "/hevy-mcp": renderHevyMcpPage,
  "/withings-mcp": renderWithingsMcpPage,
  "/oura-mcp": renderOuraMcpPage,
  "/compare/official-intervals-mcp": renderCompareOfficialPage,
  "/tools": renderToolsPage,
};
