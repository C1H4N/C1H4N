// Builds assets/stats-dark.svg and assets/stats-light.svg from the GitHub GraphQL API.
// Runs in GitHub Actions (see .github/workflows/profile-stats.yml); no dependencies.
//
// Token: STATS_TOKEN if set, otherwise the workflow's own GITHUB_TOKEN.
// With GITHUB_TOKEN only public repositories count toward languages.
// To include private repositories, add a fine-grained token with read-only
// "Metadata" access to all repositories as the repo secret STATS_TOKEN.

import { mkdir, writeFile } from "node:fs/promises";

const LOGIN = process.env.GH_LOGIN || "C1H4N";
let TOKEN = process.env.STATS_TOKEN || process.env.GITHUB_TOKEN;
// Only a STATS_TOKEN can see private repositories; without one, ask for public ones only.
let PRIVACY = process.env.STATS_TOKEN ? null : "PUBLIC";

// Repositories left out of the language breakdown (archived ones are skipped too).
const EXCLUDE_REPOS = new Set(["readmestats"]);
// Markup, styling and build files: they inflate byte counts without saying much.
const HIDE_LANGS = new Set([
  "HTML", "CSS", "SCSS", "Less", "EJS", "Shell", "PowerShell", "Batchfile",
  "Dockerfile", "CMake", "Makefile", "PLpgSQL", "TSQL",
]);
const MAX_LANGS = 8;

if (!TOKEN) {
  console.error("No token: set GITHUB_TOKEN or STATS_TOKEN.");
  process.exit(1);
}

async function gql(query, variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "profile-stats",
    },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json();
  if (!res.ok || body.errors) {
    throw new Error(`GraphQL error (${res.status}): ${JSON.stringify(body.errors || body)}`);
  }
  return body.data;
}

const CALENDAR = `query($login: String!) {
  user(login: $login) {
    contributionsCollection {
      contributionCalendar {
        totalContributions
        weeks { contributionDays { date contributionCount } }
      }
    }
  }
}`;

// OWNER is "user(login: ...)" or "viewer"; viewer is used when the token is the owner's own.
const reposQuery = (owner) => `query($after: String, $privacy: RepositoryPrivacy${owner === "viewer" ? "" : ", $login: String!"}) {
  ${owner === "viewer" ? "viewer" : "user(login: $login)"} {
    repositories(first: 100, after: $after, ownerAffiliations: OWNER, isFork: false, privacy: $privacy) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        isPrivate
        isArchived
        languages(first: 20, orderBy: { field: SIZE, direction: DESC }) {
          edges { size node { name color } }
        }
      }
    }
  }
}`;

function streaks(days) {
  let longest = 0;
  let run = 0;
  for (const d of days) {
    run = d.contributionCount > 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  // Today may simply not have contributions yet, so start from yesterday then.
  let i = days.length - 1;
  if (i >= 0 && days[i].contributionCount === 0) i--;
  let current = 0;
  while (i >= 0 && days[i].contributionCount > 0) {
    current++;
    i--;
  }
  return { current, longest };
}

async function languages() {
  const totals = new Map();
  let includesPrivate = false;
  let after = null;
  let seenPublic = 0;
  let seenPrivate = 0;
  const query = reposQuery(OWNER);
  do {
    const vars = OWNER === "viewer" ? { after, privacy: PRIVACY } : { login: LOGIN, after, privacy: PRIVACY };
    const data = await gql(query, vars);
    const page = (OWNER === "viewer" ? data.viewer : data.user).repositories;
    for (const repo of page.nodes) {
      if (repo.isPrivate) seenPrivate++;
      else seenPublic++;
      if (EXCLUDE_REPOS.has(repo.name) || repo.isArchived) continue;
      if (repo.isPrivate) includesPrivate = true;
      for (const { size, node } of repo.languages.edges) {
        if (HIDE_LANGS.has(node.name)) continue;
        const prev = totals.get(node.name) || { size: 0, color: node.color };
        prev.size += size;
        totals.set(node.name, prev);
      }
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  // Counts only: run logs of a public repository are public, so no private repository names.
  console.log(`repositories via ${OWNER}: ${seenPublic} public, ${seenPrivate} private`);

  const sorted = [...totals.entries()]
    .map(([name, v]) => ({ name, size: v.size, color: v.color || "#8b949e" }))
    .sort((a, b) => b.size - a.size);
  const sum = sorted.reduce((s, l) => s + l.size, 0) || 1;

  let list = sorted;
  if (sorted.length > MAX_LANGS) {
    const head = sorted.slice(0, MAX_LANGS - 1);
    const rest = sorted.slice(MAX_LANGS - 1).reduce((s, l) => s + l.size, 0);
    list = [...head, { name: "Other", size: rest, color: "#8b949e" }];
  }
  return { list: list.map((l) => ({ ...l, pct: (l.size / sum) * 100 })), includesPrivate };
}

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);

const THEMES = {
  dark: { fg: "#e6edf3", muted: "#9198a1", border: "#3d444d", track: "#262c36" },
  light: { fg: "#1f2328", muted: "#59636e", border: "#d1d9e0", track: "#eff2f5" },
};

const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace";

function render(theme, s) {
  const t = THEMES[theme];
  const W = 840;
  const PAD = 28;
  const inner = W - PAD * 2;

  const days = (n) => (n === 1 ? "day" : "days");
  const metrics = [
    [s.total.toLocaleString("en-US"), "", "contributions"],
    [s.activeDays.toLocaleString("en-US"), "", "active days"],
    [String(s.current), days(s.current), "current streak"],
    [String(s.longest), days(s.longest), "longest streak"],
  ];
  const colW = inner / metrics.length;

  const metricSvg = metrics
    .map(([value, unit, label], i) => {
      const x = PAD + i * colW;
      const u = unit ? `<tspan class="unit" dx="6">${esc(unit)}</tspan>` : "";
      return `<text x="${x}" y="98" class="num">${esc(value)}${u}</text>
    <text x="${x}" y="122" class="label">${esc(label)}</text>`;
    })
    .join("\n    ");

  // Language bar: segments with a 2px gap, rounded ends via clip path.
  const barY = 186;
  const barH = 8;
  const gap = 2;
  const langs = s.langs.list;
  const usable = inner - gap * Math.max(0, langs.length - 1);
  let cursor = PAD;
  const segments = langs
    .map((l) => {
      const w = Math.max(2, (l.pct / 100) * usable);
      const rect = `<rect x="${cursor.toFixed(2)}" y="${barY}" width="${w.toFixed(2)}" height="${barH}" fill="${l.color}"/>`;
      cursor += w + gap;
      return rect;
    })
    .join("");

  const perRow = 4;
  const legendColW = inner / perRow;
  const legendTop = barY + barH + 34;
  const rowH = 28;
  const legend = langs
    .map((l, i) => {
      const x = PAD + (i % perRow) * legendColW;
      const y = legendTop + Math.floor(i / perRow) * rowH;
      return `<circle cx="${x + 5}" cy="${y - 4.5}" r="5" fill="${l.color}"/>
    <text x="${x + 18}" y="${y}" class="lang">${esc(l.name)}</text>
    <text x="${x + legendColW - 20}" y="${y}" class="pct" text-anchor="end">${l.pct.toFixed(1)}%</text>`;
    })
    .join("\n    ");

  const rows = Math.max(1, Math.ceil(langs.length / perRow));
  const H = legendTop + (rows - 1) * rowH + 30;
  const scope = s.langs.includesPrivate ? "all repositories" : "public repositories";
  const updated = s.updated.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

  const desc =
    `${s.total} contributions and ${s.activeDays} active days in the last year; ` +
    `current streak ${s.current} days, longest ${s.longest} days. Languages (${scope}): ` +
    langs.map((l) => `${l.name} ${l.pct.toFixed(1)}%`).join(", ") + ".";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="title desc">
  <title id="title">GitHub activity for ${esc(LOGIN)}</title>
  <desc id="desc">${esc(desc)}</desc>
  <style>
    .head { font: 600 12px ${SANS}; fill: ${t.muted}; letter-spacing: .08em; text-transform: uppercase; }
    .meta { font: 400 12px ${SANS}; fill: ${t.muted}; }
    .num { font: 600 30px ${MONO}; fill: ${t.fg}; letter-spacing: -.02em; }
    .unit { font: 400 14px ${SANS}; fill: ${t.muted}; letter-spacing: 0; }
    .label { font: 400 13px ${SANS}; fill: ${t.muted}; }
    .lang { font: 400 13px ${SANS}; fill: ${t.fg}; }
    .pct { font: 400 12px ${MONO}; fill: ${t.muted}; }
  </style>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="6" fill="none" stroke="${t.border}"/>

  <text x="${PAD}" y="44" class="head">Last 12 months</text>
  <text x="${W - PAD}" y="44" class="meta" text-anchor="end">Updated ${esc(updated)}</text>
    ${metricSvg}

  <line x1="${PAD}" y1="146" x2="${W - PAD}" y2="146" stroke="${t.border}"/>
  <text x="${PAD}" y="${barY - 14}" class="head">Languages</text>
  <text x="${W - PAD}" y="${barY - 14}" class="meta" text-anchor="end">by code size, ${scope}</text>
  <clipPath id="bar"><rect x="${PAD}" y="${barY}" width="${inner}" height="${barH}" rx="${barH / 2}"/></clipPath>
  <rect x="${PAD}" y="${barY}" width="${inner}" height="${barH}" rx="${barH / 2}" fill="${t.track}"/>
  <g clip-path="url(#bar)">${segments}</g>
    ${legend}
</svg>
`;
}

// If STATS_TOKEN has expired or been revoked, fall back to public data instead of failing.
let OWNER = "user";
if (process.env.STATS_TOKEN) {
  try {
    const { viewer } = await gql("query { viewer { login } }");
    if (viewer.login.toLowerCase() === LOGIN.toLowerCase()) OWNER = "viewer";
    console.log(`STATS_TOKEN accepted (owner token: ${OWNER === "viewer"})`);
  } catch (err) {
    if (!process.env.GITHUB_TOKEN) throw err;
    console.warn(`STATS_TOKEN rejected, using public data only. ${err.message}`);
    TOKEN = process.env.GITHUB_TOKEN;
    PRIVACY = "PUBLIC";
  }
}

const cal = (await gql(CALENDAR, { login: LOGIN })).user.contributionsCollection.contributionCalendar;
const days = cal.weeks.flatMap((w) => w.contributionDays);
const { current, longest } = streaks(days);
const stats = {
  total: cal.totalContributions,
  activeDays: days.filter((d) => d.contributionCount > 0).length,
  current,
  longest,
  langs: await languages(),
  updated: new Date(),
};

await mkdir("assets", { recursive: true });
await writeFile("assets/stats-dark.svg", render("dark", stats));
await writeFile("assets/stats-light.svg", render("light", stats));
console.log(
  `contributions=${stats.total} active=${stats.activeDays} streak=${current}/${longest} ` +
    `langs=${stats.langs.list.map((l) => `${l.name}:${l.pct.toFixed(1)}`).join(",")} private=${stats.langs.includesPrivate}`,
);
