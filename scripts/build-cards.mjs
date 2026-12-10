#!/usr/bin/env node
// Builds the profile README's activity and overview cards from the GitHub GraphQL API.
//
//   GITHUB_TOKEN=<token> node scripts/build-cards.mjs <username> [outDir]
//
// The Actions GITHUB_TOKEN is enough. Repositories and languages are public ones only;
// contribution counts include private work when "Private contributions" is switched on
// in the profile settings (GitHub reports those as counts, without details).
//
// Every request has to succeed before anything is written, so a failed run leaves the
// previous cards in place instead of committing an error image.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const login = process.argv[2] || process.env.GITHUB_REPOSITORY_OWNER;
const outDir = process.argv[3] || fileURLToPath(new URL("../assets/stats/", import.meta.url));
const token = process.env.GITHUB_TOKEN;

if (!login || !token) {
  console.error("usage: GITHUB_TOKEN=<token> node scripts/build-cards.mjs <username> [outDir]");
  process.exit(1);
}

// Theme: matches assets/hero.svg.
const C = {
  bg0: "#0b1221",
  bg1: "#0d1a30",
  border: "#1e3a5f",
  text: "#f1f5f9",
  muted: "#94a3b8",
  faint: "#64748b",
  accent: "#22d3ee",
  // Contribution levels, none -> most: one cyan ramp, brighter = more.
  levels: ["#132038", "#164e63", "#0e7490", "#06b6d4", "#67e8f9"],
  // Language slots in a fixed order, checked for colour-blind separation between
  // neighbours on bg0. "Other" is the neutral slate.
  langs: ["#0891b2", "#d97706", "#8b5cf6", "#0d9488", "#f43f5e"],
  other: "#475569",
};
const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, Consolas, 'Liberation Mono', Menlo, monospace`;
const W = 900;
const PAD = 32;
const TOP_LANGS = 5;

// ── GitHub ──────────────────────────────────────────────────────────────────

async function gql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "profile-cards",
    },
    body: JSON.stringify({ query, variables: { login, ...variables } }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.errors?.length || !body.data?.user) {
    const why = body.errors?.map((e) => e.message).join("; ") || body.message || `${res.status} ${res.statusText}`;
    throw new Error(`GitHub GraphQL request failed: ${why}`);
  }
  return body.data.user;
}

const PROFILE = `query($login: String!) {
  user(login: $login) {
    contributionsCollection {
      contributionYears
      totalCommitContributions
      restrictedContributionsCount
      contributionCalendar {
        totalContributions
        weeks { contributionDays { date weekday contributionCount contributionLevel } }
      }
    }
  }
}`;

const REPOS = `query($login: String!, $after: String) {
  user(login: $login) {
    repositories(first: 100, after: $after, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        stargazerCount
        languages(first: 20, orderBy: { field: SIZE, direction: DESC }) {
          edges { size node { name } }
        }
      }
    }
  }
}`;

// One aliased contributionsCollection per year, for all-time totals and streaks.
function yearsQuery(years) {
  const now = Date.now();
  const fields = years.map((y) => {
    const to = new Date(Math.min(Date.UTC(y, 11, 31, 23, 59, 59), now)).toISOString();
    return `y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${to}") {
      contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
    }`;
  });
  return `query($login: String!) { user(login: $login) { ${fields.join("\n")} } }`;
}

async function fetchRepos() {
  const repos = [];
  let after = null;
  let totalCount = 0;
  do {
    const { repositories } = await gql(REPOS, { after });
    totalCount = repositories.totalCount;
    repos.push(...repositories.nodes);
    after = repositories.pageInfo.hasNextPage ? repositories.pageInfo.endCursor : null;
  } while (after);
  return { repos, totalCount };
}

// ── Numbers ─────────────────────────────────────────────────────────────────

const DAY = 86_400_000;
const utc = (date) => new Date(`${date}T00:00:00Z`);
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const weekStart = (ms) => ms - new Date(ms).getUTCDay() * DAY; // weeks start on Sunday, as on GitHub

// Consecutive weeks with at least one contribution. The current week still counts as
// unbroken while it has none, because it is not over yet.
function weeklyStreaks(dayCounts, todayMs) {
  const weeks = new Map();
  for (const [date, n] of dayCounts) {
    const key = weekStart(utc(date).getTime());
    weeks.set(key, (weeks.get(key) || 0) + n);
  }
  const keys = [...weeks.keys()].sort((a, b) => a - b);
  const thisWeek = weekStart(todayMs);

  let longest = { length: 0, from: null, to: null };
  let run = { length: 0, from: null, to: null };
  for (let w = keys[0]; w <= thisWeek; w += 7 * DAY) {
    if ((weeks.get(w) || 0) > 0) {
      run = run.length ? { ...run, length: run.length + 1, to: w } : { length: 1, from: w, to: w };
      if (run.length > longest.length) longest = run;
    } else {
      run = { length: 0, from: null, to: null };
    }
  }

  let current = { length: 0, from: null };
  let w = (weeks.get(thisWeek) || 0) > 0 ? thisWeek : thisWeek - 7 * DAY;
  while ((weeks.get(w) || 0) > 0) {
    current = { length: current.length + 1, from: w };
    w -= 7 * DAY;
  }
  return { current, longest };
}

function topLanguages(repos) {
  const bytes = new Map();
  for (const repo of repos) {
    for (const { size, node } of repo.languages.edges) {
      bytes.set(node.name, (bytes.get(node.name) || 0) + size);
    }
  }
  const total = [...bytes.values()].reduce((a, b) => a + b, 0);
  if (!total) return [];
  const ranked = [...bytes].sort((a, b) => b[1] - a[1]);
  const parts = ranked.slice(0, TOP_LANGS).map(([name, size], i) => ({ name, share: size / total, color: C.langs[i] }));
  const rest = ranked.slice(TOP_LANGS).reduce((a, [, size]) => a + size, 0);
  if (rest > 0) parts.push({ name: "Other", share: rest / total, color: C.other });
  return parts;
}

// ── Formatting ──────────────────────────────────────────────────────────────

const num = (n) => n.toLocaleString("en-US");
const r1 = (n) => Math.round(n * 10) / 10;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthDay = (ms) => `${MONTHS[new Date(ms).getUTCMonth()]} ${new Date(ms).getUTCDate()}`;
const fullDate = (ms) => `${monthDay(ms)}, ${new Date(ms).getUTCFullYear()}`;
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? "" : "s"}`;
const pct = (share) => (share >= 0.1 ? `${Math.round(share * 100)}%` : `${(share * 100).toFixed(1)}%`);

function span(fromMs, toMs) {
  const a = new Date(fromMs);
  const b = new Date(toMs);
  const [ma, mb] = [MONTHS[a.getUTCMonth()], MONTHS[b.getUTCMonth()]];
  const [ya, yb] = [a.getUTCFullYear(), b.getUTCFullYear()];
  if (ya !== yb) return `${ma} ${ya} – ${mb} ${yb}`;
  return ma === mb ? `${ma} ${ya}` : `${ma} – ${mb} ${ya}`;
}

// ── SVG ─────────────────────────────────────────────────────────────────────

function frame({ height, title, desc, body, extraStyle = "" }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${height}" width="${W}" height="${height}" role="img" aria-labelledby="t d">
  <title id="t">${esc(title)}</title>
  <desc id="d">${esc(desc)}</desc>
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${C.bg0}"/>
      <stop offset="100%" stop-color="${C.bg1}"/>
    </linearGradient>
    <radialGradient id="glow" cx="8%" cy="0%" r="60%">
      <stop offset="0%" stop-color="${C.accent}" stop-opacity="0.07"/>
      <stop offset="100%" stop-color="${C.accent}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <style>
    .s { font-family: ${SANS}; }
    .m { font-family: ${MONO}; }
    .eyebrow { font: 500 12px ${MONO}; fill: ${C.accent}; letter-spacing: 0.06em; }
    .label { font: 400 13px ${SANS}; fill: ${C.muted}; }
    .value { font: 600 24px ${SANS}; fill: ${C.text}; }
    .name { font: 500 13px ${SANS}; fill: ${C.text}; }
    .note { font: 400 11.5px ${MONO}; fill: ${C.muted}; }
    .in { animation: in .6s cubic-bezier(.2,.7,.2,1) both; }
    @keyframes in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
    ${extraStyle}
    @media (prefers-reduced-motion: reduce) { .in, .col { animation: none; } }
  </style>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${height - 1}" rx="14" fill="url(#bg)" stroke="${C.border}"/>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${height - 1}" rx="14" fill="url(#glow)"/>
${body}
</svg>
`;
}

function tile(x, y, label, value, note, delay) {
  return `  <g class="in" style="animation-delay:${delay}s">
    <text x="${x}" y="${y}" class="label">${esc(label)}</text>
    <text x="${x}" y="${y + 30}" class="value">${esc(value)}</text>
    <text x="${x}" y="${y + 50}" class="note">${esc(note)}</text>
  </g>`;
}

function activityCard({ calendar, streaks, best, updatedMs }) {
  const weeks = calendar.weeks;
  const gridX = PAD + 30;
  const pitch = (W - PAD - gridX) / weeks.length;
  const cell = r1(pitch - 3);
  const gridY = 150;
  const gridBottom = gridY + 7 * pitch;
  const height = Math.round(gridBottom + 58);

  const levelIndex = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };
  const cols = weeks
    .map((week, i) => {
      const x = r1(gridX + i * pitch);
      const rects = week.contributionDays
        .map((d) => {
          const y = r1(gridY + d.weekday * pitch);
          const fill = C.levels[levelIndex[d.contributionLevel] ?? 0];
          const ring = d.date === best.date ? ` stroke="${C.text}" stroke-width="1.5"` : "";
          return `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="2.5" fill="${fill}"${ring}/>`;
        })
        .join("");
      return `    <g class="col" style="animation-delay:${r1(0.35 + i * 0.012)}s">${rects}</g>`;
    })
    .join("\n");

  // Month names over the first column whose Sunday falls in that month.
  const months = [];
  weeks.forEach((week, i) => {
    const m = utc(week.contributionDays[0].date).getUTCMonth();
    if (!months.length || months.at(-1).m !== m) months.push({ i, m });
  });
  if (months.length > 1 && months[1].i - months[0].i < 3) months.shift();
  const monthLabels = months
    .map(({ i, m }) => `<text x="${r1(gridX + i * pitch)}" y="${gridY - 10}" class="note">${MONTHS[m]}</text>`)
    .join("");
  const dayLabels = [
    [1, "Mon"],
    [3, "Wed"],
    [5, "Fri"],
  ]
    .map(([d, name]) => `<text x="${PAD}" y="${r1(gridY + d * pitch + cell - 2)}" class="note">${name}</text>`)
    .join("");

  const { current, longest } = streaks;
  const tiles = [
    ["Weekly streak", plural(current.length, "week"), current.length ? `since ${fullDate(current.from)}` : "none yet this week"],
    ["Longest streak", plural(longest.length, "week"), !longest.length ? "–" : longest.from === current.from ? "ongoing" : span(longest.from, longest.to)],
    ["Best day", num(best.count), best.count ? fullDate(utc(best.date).getTime()) : "–"],
  ];
  const tileW = 170;
  const tileSvg = tiles
    .map(([label, value, note], i) => tile(W - PAD - (tiles.length - i) * tileW + 24, 44, label, value, note, 0.15 + i * 0.08))
    .join("\n");

  const legendX = W - PAD - 5 * 16 - 36;
  const legendY = Math.round(gridBottom + 26);
  const legend = `  <g class="in" style="animation-delay:1s">
    <text x="${legendX - 8}" y="${legendY + 9}" class="note" text-anchor="end">Less</text>
    ${C.levels.map((c, i) => `<rect x="${legendX + i * 16}" y="${legendY}" width="12" height="12" rx="2.5" fill="${c}"/>`).join("")}
    <text x="${legendX + 5 * 16 + 4}" y="${legendY + 9}" class="note">More</text>
    <rect x="${PAD + 0.75}" y="${legendY + 0.75}" width="10.5" height="10.5" rx="2.5" fill="${C.levels[0]}" stroke="${C.text}" stroke-width="1.5"/>
    <text x="${PAD + 20}" y="${legendY + 9}" class="note">best day · updated ${esc(fullDate(updatedMs))}</text>
  </g>`;

  const total = calendar.totalContributions;
  const body = `  <g class="in" style="animation-delay:.05s">
    <text x="${PAD}" y="48" class="eyebrow">// LAST 12 MONTHS</text>
    <text x="${PAD}" y="94" class="s"><tspan font-size="44" font-weight="600" fill="${C.text}">${num(total)}</tspan><tspan dx="12" font-size="16" fill="${C.muted}">contribution${total === 1 ? "" : "s"}</tspan></text>
  </g>
${tileSvg}
  <g class="in" style="animation-delay:.3s">${monthLabels}${dayLabels}</g>
${cols}
${legend}`;

  return frame({
    height,
    title: `${login}: GitHub contributions, last 12 months`,
    desc:
      `${num(total)} contributions in the last 12 months. ` +
      `Current weekly streak ${plural(current.length, "week")}; longest ${plural(longest.length, "week")}. ` +
      `Best day ${best.date} with ${plural(best.count, "contribution")}.`,
    body,
    extraStyle: `.col { animation: col .5s ease-out both; }
    @keyframes col { from { opacity: 0; } to { opacity: 1; } }`,
  });
}

function overviewCard({ stats, langs }) {
  const height = 230;
  const colW = 146;
  const tiles = [
    ["Contributions", num(stats.allTime), `since ${stats.firstYear}`],
    ["Active days", num(stats.activeDays), "last 12 months"],
    ["In private repos", num(stats.private), "last 12 months"],
    ["Public commits", num(stats.commits), "last 12 months"],
    ["Public repos", num(stats.repos), "excluding forks"],
    ["Stars earned", num(stats.stars), "on public repos"],
  ]
    .map(([label, value, note], i) => tile(PAD + (i % 3) * colW, 78 + Math.floor(i / 3) * 74, label, value, note, 0.1 + i * 0.06))
    .join("\n");

  const sepX = 470;
  const lx = sepX + 34;
  const barW = W - PAD - lx;
  const gap = 2;
  const usable = barW - gap * (langs.length - 1);
  let cursor = lx;
  const segments = langs
    .map((p) => {
      const w = Math.max(3, p.share * usable);
      const s = `<rect x="${r1(cursor)}" y="76" width="${r1(w)}" height="8" rx="4" fill="${p.color}"/>`;
      cursor += w + gap;
      return s;
    })
    .join("");
  const legendColW = barW / 2;
  const legend = langs
    .map((p, i) => {
      const x = r1(lx + (i % 2) * legendColW);
      const y = 120 + Math.floor(i / 2) * 30;
      return `<circle cx="${x + 5}" cy="${y - 4.5}" r="5" fill="${p.color}"/><text x="${x + 18}" y="${y}" class="name">${esc(p.name)}</text><text x="${r1(x + legendColW - 22)}" y="${y}" class="note" text-anchor="end">${pct(p.share)}</text>`;
    })
    .join("\n    ");

  const body = `  <text x="${PAD}" y="48" class="eyebrow in" style="animation-delay:.05s">// AT A GLANCE</text>
${tiles}
  <line x1="${sepX}" y1="36" x2="${sepX}" y2="${height - 36}" stroke="${C.border}" stroke-opacity=".7"/>
  <g class="in" style="animation-delay:.3s">
    <text x="${lx}" y="48" class="eyebrow">// TOP LANGUAGES</text>
    <text x="${W - PAD}" y="48" class="note" text-anchor="end">by code size</text>
    ${segments}
    ${legend}
  </g>`;

  return frame({
    height,
    title: `${login}: GitHub stats and top languages`,
    desc:
      `${num(stats.allTime)} contributions since ${stats.firstYear}. In the last 12 months: ${num(stats.activeDays)} active days, ` +
      `${num(stats.private)} contributions in private repositories, ${num(stats.commits)} public commits. ` +
      `${num(stats.repos)} public repositories with ${num(stats.stars)} stars. ` +
      `Top languages: ${langs.map((p) => `${p.name} ${pct(p.share)}`).join(", ")}.`,
    body,
  });
}

// ── Main ────────────────────────────────────────────────────────────────────

const profile = await gql(PROFILE);
const cc = profile.contributionsCollection;
const years = [...cc.contributionYears].sort();
const [yearData, { repos, totalCount }] = await Promise.all([gql(yearsQuery(years)), fetchRepos()]);

const dayCounts = new Map();
let allTime = 0;
for (const y of years) {
  const cal = yearData[`y${y}`].contributionCalendar;
  allTime += cal.totalContributions;
  for (const week of cal.weeks) {
    for (const d of week.contributionDays) {
      if (d.date.startsWith(`${y}-`)) dayCounts.set(d.date, d.contributionCount);
    }
  }
}

const calendar = cc.contributionCalendar;
const lastYearDays = calendar.weeks.flatMap((w) => w.contributionDays);
if (!lastYearDays.length) throw new Error("GitHub returned an empty contribution calendar");

const best = lastYearDays.reduce(
  (top, d) => (d.contributionCount >= top.count ? { date: d.date, count: d.contributionCount } : top),
  { date: null, count: 0 },
);
const nowMs = Date.now();
const todayMs = utc(iso(nowMs)).getTime();
const streaks = weeklyStreaks(dayCounts, todayMs);
const langs = topLanguages(repos);

const stats = {
  allTime,
  firstYear: years[0],
  activeDays: lastYearDays.filter((d) => d.contributionCount > 0).length,
  private: cc.restrictedContributionsCount,
  commits: cc.totalCommitContributions,
  stars: repos.reduce((a, r) => a + r.stargazerCount, 0),
  repos: totalCount,
};

const files = {
  "activity.svg": activityCard({ calendar, streaks, best, updatedMs: nowMs }),
  "overview.svg": overviewCard({ stats, langs }),
};

await mkdir(outDir, { recursive: true });
for (const [name, svg] of Object.entries(files)) {
  await writeFile(join(outDir, name), svg);
}

console.log(
  `${login}: ${num(calendar.totalContributions)} contributions (12 mo), ${num(allTime)} all-time since ${years[0]}, ` +
    `weekly streak ${streaks.current.length} (longest ${streaks.longest.length}), ` +
    `${langs.length} language segments, ${num(stats.repos)} repos → ${outDir}`,
);
