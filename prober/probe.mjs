#!/usr/bin/env node
// Getloy status prober. Runs on the office Pi (Cambodia egress) through the
// self-hosted runner "innorpi42-prober", every 5 minutes, from .github/workflows/prober.yml.
//
// Why not the Upptime action itself: its dist bundles an x86-64 native
// node-libcurl binding; on arm64 the prebuild needs GLIBCXX_3.4.32 / GLIBC_2.38
// which Debian 12 on the Pi does not have, and compiling 5.0.2 from source
// fails against libcurl 7.88 (websocket API). This script is dependency-free
// (node 22 fetch only) and writes the same history format the hosted
// summary/graphs/site workflows consume.
//
// Behaviour mirrors the parts of Upptime that matter here:
//  - history/<slug>.yml per site, one commit per state change, message format
//    "<emoji> <name> is <status> (<code> in <ms> ms) [skip ci] [upptime]"
//  - incident issues only for sites that are NOT suppressed: the open issue
//    labelled "prober-suppression" lists upstream slugs in its
//    <!-- expectedDown --> block (we monitor third parties but have no power
//    to fix them). The label is NOT "maintenance": the status page renders
//    maintenance-labelled issues as a Scheduled Maintenance banner.
//  - Telegram message on every state change, never a daily "all fine"
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";

const REPO = process.env.GITHUB_REPOSITORY || "getloy/getloy-status";
const TOKEN = process.env.GITHUB_TOKEN || "";
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TG_CHAT = process.env.TELEGRAM_CHAT_ID || "";
const EMOJI = { up: "🟩", down: "🟥", degraded: "🟨" };
const DRY = process.argv.includes("--dry-run");

function parseSites(text) {
  const sites = [];
  let cur = null;
  let inSites = false;
  let listKey = null;
  for (const raw of text.split("\n")) {
    if (!raw.trim() || raw.trimStart().startsWith("#")) continue;
    const indent = raw.match(/^ */)[0].length;
    if (indent === 0) {
      inSites = raw.startsWith("sites:");
      cur = null;
      listKey = null;
      continue;
    }
    if (!inSites) continue;
    if (indent === 2 && raw.trimStart().startsWith("- ")) {
      cur = {};
      sites.push(cur);
      listKey = null;
      const rest = raw.trimStart().slice(2);
      const i = rest.indexOf(":");
      if (i > 0) cur[rest.slice(0, i).trim()] = unquote(rest.slice(i + 1).trim());
      continue;
    }
    if (indent >= 4 && cur) {
      const m = raw.trim();
      if (m.startsWith("- ")) {
        if (listKey) (cur[listKey] = cur[listKey] || []).push(unquote(m.slice(2).trim()));
        continue;
      }
      const i = m.indexOf(":");
      if (i > 0) {
        listKey = m.slice(0, i).trim();
        cur[listKey] = unquote(m.slice(i + 1).trim());
      }
    }
  }
  return sites;
}
const unquote = (s) => s.replace(/^["']|["']$/g, "");
const slug = (name) =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const subEnv = (v) => v.replace(/\$([A-Z0-9_]+)/g, (m, k) => process.env[k] || m);

async function check(site) {
  const headers = {};
  for (const h of site.headers || []) {
    const i = h.indexOf(":");
    if (i > 0) headers[h.slice(0, i).trim()] = subEnv(h.slice(i + 1).trim());
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  const t0 = Date.now();
  try {
    const res = await fetch(site.url, {
      headers,
      redirect: "follow",
      signal: ctrl.signal,
    });
    const ms = Date.now() - t0;
    const body = (await res.text()).slice(0, 4000);
    let status;
    if (site.__dangerous__body_down && body.includes(site.__dangerous__body_down))
      status = "down";
    else {
      const expected = (site.expectedStatusCodes || ["200"]).map(Number);
      status = expected.includes(res.status) ? "up" : "down";
    }
    return { status, code: res.status, ms };
  } catch {
    // network-level failure (DNS, connect, timeout): retry before calling it
    // down, so one blip does not open a ticket or flip the page
    for (let attempt = 1; attempt < 3; attempt++) {
      await new Promise((r) => setTimeout(r, 5000));
      try {
        const res2 = await fetch(site.url, {
          headers,
          redirect: "follow",
          signal: AbortSignal.timeout(20000),
        });
        const ms2 = Date.now() - t0;
        const body2 = (await res2.text()).slice(0, 4000);
        let st2;
        if (site.__dangerous__body_down && body2.includes(site.__dangerous__body_down))
          st2 = "down";
        else {
          const exp2 = (site.expectedStatusCodes || ["200"]).map(Number);
          st2 = exp2.includes(res2.status) ? "up" : "down";
        }
        return { status: st2, code: res2.status, ms: ms2 };
      } catch {
        /* keep trying */
      }
    }
    return { status: "down", code: 0, ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

function gh(path, opts = {}) {
  return fetch(`https://api.github.com${path}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "getloy-status-prober",
      "Content-Type": "application/json",
    },
  }).then(async (r) => (r.ok ? r.json() : null));
}

async function suppressedSlugs() {
  if (!TOKEN) return null;
  const issues = await gh(
    "/repos/" + REPO + "/issues?labels=prober-suppression&state=open&per_page=5"
  );
  if (!issues) return null;
  const set = new Set();
  for (const issue of issues) {
    const m = (issue.body || "").match(/expectedDown:\s*([^\n>]+)/);
    if (m) for (const s of m[1].split(",")) if (s.trim()) set.add(s.trim());
  }
  return set;
}

async function openIssueFor(s, slugStr, r) {
  const found = await gh(
    `/repos/${REPO}/issues?labels=status,${slugStr}&state=open&per_page=1`
  );
  if (found && found.length) return found[0].number;
  const created = await gh(`/repos/${REPO}/issues`, {
    method: "POST",
    body: JSON.stringify({
      title: `🛑 ${s.name} is down`,
      body: `HTTP code: ${r.code}, response time: ${r.ms} ms. Checked from the office Pi (Cambodia egress) by prober/probe.mjs.`,
      labels: ["status", slugStr],
    }),
  });
  return created ? created.number : null;
}

async function closeIssueFor(s, slugStr, r) {
  const found = await gh(
    `/repos/${REPO}/issues?labels=status,${slugStr}&state=open&per_page=1`
  );
  if (!found || !found.length) return;
  await gh(`/repos/${REPO}/issues/${found[0].number}/comments`, {
    method: "POST",
    body: JSON.stringify({
      body: `Recovered: ${r.code} in ${r.ms} ms.`,
    }),
  });
  await gh(`/repos/${REPO}/issues/${found[0].number}`, {
    method: "PATCH",
    body: JSON.stringify({ state: "closed" }),
  });
}

async function telegram(text) {
  if (!TG_TOKEN || !TG_CHAT) return;
  await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: TG_CHAT, text }),
  }).catch(() => {});
}

function git(args) {
  return execSync(`git ${args}`, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function main() {
  const config = parseSites(readFileSync(".upptimerc.yml", "utf8"));
  const suppressed = await suppressedSlugs();
  const canIssue = Boolean(TOKEN) && suppressed !== null;
  if (suppressed === null)
    console.log("maintenance list unavailable: incident issues suppressed this run");
  for (const site of config) {
    const slugStr = slug(site.name);
    const before = existsSync(`history/${slugStr}.yml`)
      ? readFileSync(`history/${slugStr}.yml`, "utf8")
      : "";
    const prev = (before.match(/^status: (\w+)/m) || [])[1] || null;
    const startTime =
      (before.match(/^startTime: (.+)$/m) || [])[1] ||
      (suppressed && suppressed.has(slugStr)
        ? "2026-01-01T00:00:00.000Z"
        : new Date().toISOString());
    const r = await check(site);
    const changed = prev !== r.status;
    const yml =
      `url: ${site.url}\n` +
      `status: ${r.status}\n` +
      `code: ${r.code}\n` +
      `responseTime: ${r.ms}\n` +
      `lastUpdated: ${new Date().toISOString()}\n` +
      `startTime: ${startTime}\n` +
      `generator: Upptime <https://github.com/upptime/upptime>\n`;
    console.log(
      `${EMOJI[r.status]} ${site.name}: ${r.status} (${r.code} in ${r.ms} ms)` +
        (changed ? " [changed]" : "")
    );
    if (changed && !DRY) {
      writeFileSync(`history/${slugStr}.yml`, yml);
      git(`add history/${slugStr}.yml`);
      git(
        `-c user.name="Upptime Bot" -c user.email="73812536+upptime-bot@users.noreply.github.com" commit -q -m "${EMOJI[r.status]} ${site.name} is ${r.status} (${r.code} in ${r.ms} ms) [skip ci] [upptime]"`
      );
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          git("push -q origin main");
          break;
        } catch {
          git("pull -q --rebase origin main");
        }
      }
      if (canIssue) {
        if (r.status === "down") await openIssueFor(site, slugStr, r);
        else if (r.status === "up" && prev === "down")
          await closeIssueFor(site, slugStr, r);
      }
      await telegram(
        `${EMOJI[r.status]} Getloy status: ${site.name} is ${r.status} ` +
          `(${r.code} in ${r.ms} ms), checked from the office Pi.`
      );
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});