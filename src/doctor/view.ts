import { protocols } from "./probes.js";

import type { Result } from "./doctor.js";
import type { PublicRun } from "./store.js";

const esc = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ] ?? char,
  );
const passed = (results: Result[]) =>
  results.filter((item) => item.verdict === "pass").length;
const names = {
  chat: "Chat Completions",
  responses: "Responses",
  messages: "Messages",
};
const versionOrder = new Intl.Collator("en", { numeric: true });
const newestFirst = (a: PublicRun, b: PublicRun) =>
  versionOrder.compare(b.report.runtime.version, a.report.runtime.version) ||
  b.report.startedAt.localeCompare(a.report.startedAt) ||
  a.id.localeCompare(b.id);

function seriesKey(run: PublicRun) {
  const { model, runtime } = run.report;
  return JSON.stringify([
    model,
    runtime.quant,
    runtime.server,
    runtime.weightsHash,
    runtime.profile,
    run.origin,
  ]);
}

function compare(run: PublicRun, runs: PublicRun[]) {
  const versions = runs
    .filter((other) => seriesKey(other) === seriesKey(run))
    .sort(newestFirst);
  const baseline = versions.find(
    (other) =>
      versionOrder.compare(
        other.report.runtime.version,
        run.report.runtime.version,
      ) < 0,
  );
  const oldPasses = new Set(
    baseline?.report.results
      .filter((item) => item.verdict === "pass")
      .map((item) => item.id),
  );
  const regressions = new Set(
    run.report.results
      .filter(
        (item) =>
          item.verdict !== "pass" &&
          item.verdict !== "inconclusive" &&
          oldPasses.has(item.id),
      )
      .map((item) => item.id),
  );
  const oldFailures = new Set(
    baseline?.report.results
      .filter(
        (item) => item.verdict !== "pass" && item.verdict !== "inconclusive",
      )
      .map((item) => item.id),
  );
  const gains = run.report.results.filter(
    (item) => item.verdict === "pass" && oldFailures.has(item.id),
  ).length;
  const lastGood = versions.find(
    (other) => passed(other.report.results) === other.report.results.length,
  );
  return { versions, baseline, regressions, gains, lastGood };
}

function changeLabel(gains: number, losses: number) {
  const up = gains ? `<span class="good">+${gains} passing</span>` : "";
  const down = losses
    ? `<span class="regression">${losses} ${losses === 1 ? "regression" : "regressions"}</span>`
    : "";
  return [up, down].filter(Boolean).join(" · ");
}

function layout(title: string, content: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} · ToolBridge Doctor</title><link rel="stylesheet" href="/style.css"></head>
  <body><header class="mast"><div class="shell mast-inner"><a class="brand" href="/"><span aria-hidden="true" class="mark">⌁</span> ToolBridge <strong>Doctor</strong></a>
  <nav aria-label="Main"><a href="/">Matrix</a><a href="/api/runs">JSON API <span aria-hidden="true">↗</span></a></nav></div></header>
  <main class="shell">${content}</main></body></html>`;
}

function resultCell(items: Result[]) {
  const good = passed(items);
  const unsupported = items.filter(
    (item) => item.verdict === "unsupported",
  ).length;
  return `<span class="count ${good === items.length ? "good" : unsupported === items.length ? "muted" : "mixed"}">${good}<span class="total"> / ${items.length}</span></span>`;
}

export function home(
  runs: PublicRun[],
  modelFilter: string | null,
  server: string | null,
) {
  const groups = new Map<string, [PublicRun, ...PublicRun[]]>();
  for (const run of runs) {
    const key = seriesKey(run);
    const group = groups.get(key);
    if (group) {
      group.push(run);
    } else {
      groups.set(key, [run]);
    }
  }
  const distinct = (values: string[]) => [...new Set(values)];
  const tables = [...groups.values()]
    .sort(
      (a, b) =>
        a[0].report.model.localeCompare(b[0].report.model) ||
        a[0].report.runtime.server.localeCompare(b[0].report.runtime.server),
    )
    .map((group) => {
      const rows = group
        .sort(newestFirst)
        .map((run) => {
          const { runtime, results } = run.report;
          const { lastGood, regressions, gains } = compare(run, group);
          return `<tr><th scope="row"><a href="/runs/${run.id}">${esc(runtime.version)} <span class="arrow" aria-hidden="true">↗</span></a></th>
      ${protocols.map((protocol) => `<td>${resultCell(results.filter((item) => item.id.startsWith(protocol + "/")))}</td>`).join("")}
      <td>${changeLabel(gains, regressions.size) || "—"}</td>
      <td>${lastGood ? esc(lastGood.report.runtime.version) : "—"}</td></tr>`;
        })
        .join("");
      const run = group[0];
      const { model, runtime } = run.report;
      return `<section class="card"><header class="card-head"><h2>${esc(model)}</h2><p>${esc(runtime.server)} <span>·</span> ${esc(runtime.quant)} <span>·</span> ${esc(run.origin)}</p></header>
      <div class="table-scroll"><table aria-label="${esc(model + " on " + runtime.server)}"><thead><tr><th scope="col">Version</th>${protocols.map((protocol) => `<th scope="col">${names[protocol]}</th>`).join("")}<th scope="col">Change</th><th scope="col">Last good</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
    })
    .join("");
  return layout(
    "Compatibility matrix",
    `
  <section class="hero"><h1>Tool calling<br>compatibility matrix</h1><p>Check what changed between local server releases. Pick a version to see results by API, transport and tool shape.</p>
    <dl class="stats"><div><dt>Recorded runs</dt><dd>${runs.length}</dd></div><div><dt>Models</dt><dd>${distinct(runs.map((run) => run.report.model)).length}</dd></div><div><dt>Servers</dt><dd>${distinct(runs.map((run) => run.report.runtime.server)).length}</dd></div></dl></section>
  <form method="get" action="/" class="filters"><label>Model<input name="model" value="${esc(modelFilter ?? "")}" placeholder="All models" list="models"></label>
    <datalist id="models">${distinct(runs.map((run) => run.report.model))
      .map((value) => `<option value="${esc(value)}">`)
      .join("")}</datalist>
    <label>Server<input name="server" value="${esc(server ?? "")}" placeholder="All servers" list="servers"></label>
    <datalist id="servers">${distinct(
      runs.map((run) => run.report.runtime.server),
    )
      .map((value) => `<option value="${esc(value)}">`)
      .join("")}</datalist>
    <button type="submit">Filter</button>${modelFilter || server ? '<a href="/">Clear filters</a>' : ""}</form>
  <p class="guide">Cells show checks passed. Changes compare with the preceding measured version. “Last good” requires all checks to pass.</p>
  ${tables || '<section class="card empty">No approved runs match these filters.</section>'}`,
  );
}

export function detail(
  run: PublicRun,
  comparison: PublicRun[],
  origin: string,
) {
  const { runtime, results, model, startedAt } = run.report;
  const { versions, baseline, regressions, gains } = compare(run, comparison);
  const changes = changeLabel(gains, regressions.size);
  const history = results
    .map((item) => {
      const checked = versions.map((other) => ({
        other,
        result: other.report.results.find((result) => result.id === item.id),
      }));
      const lastGood = checked.find(
        (entry) => entry.result?.verdict === "pass",
      );
      return `<tr><th scope="row"><code>${esc(item.id)}</code></th><td><strong class="${item.verdict === "pass" ? "good" : regressions.has(item.id) ? "regression" : ""}">${esc(item.verdict)}</strong></td>
      <td>${esc(item.detail)}${item.control !== "unneeded" ? `<br><small>Prompt control: ${esc(item.control)}</small>` : ""}</td>
      <td>${lastGood ? `<a href="/runs/${lastGood.other.id}">${esc(lastGood.other.report.runtime.version)}</a>` : "—"}</td>
      <td><details><summary>${checked.length} runs</summary><ul>${checked
        .map(
          ({ other, result }) =>
            `<li><a href="/runs/${other.id}">${esc(other.report.runtime.version)}</a> · ${esc(other.report.startedAt.slice(0, 10))} · ${esc(result?.verdict ?? "missing")}</li>`,
        )
        .join("")}</ul></details></td></tr>`;
    })
    .join("");
  return layout(
    model + " · " + runtime.version,
    `
  <section class="hero compact"><a href="/">← All versions</a><h1>${esc(model)}</h1>
    <p>${esc(runtime.server)} ${esc(runtime.version)} · ${esc(runtime.quant)} · ${esc(run.origin)} · ${esc(startedAt.slice(0, 10))}</p>
    <p>${resultCell(results)} checks passed ${changes ? `· ${changes}` : ""}</p>
    ${baseline ? `<p>Compared with <a href="/runs/${baseline.id}">${esc(baseline.report.runtime.version)}</a>.</p>` : ""}</section>
  <div class="card table-scroll"><table><thead><tr><th scope="col">Check</th><th scope="col">Result</th><th scope="col">Evidence</th><th scope="col">Last good</th><th scope="col">History</th></tr></thead>
    <tbody>${history}</tbody></table></div>
  <section class="card metadata"><h2>Run details</h2><dl><dt>Runtime</dt><dd>${esc(runtime.profile)}</dd>
    <dt>Template SHA-256</dt><dd><code>${runtime.templateHash}</code></dd><dt>Weights SHA-256</dt><dd><code>${runtime.weightsHash}</code></dd></dl>
    <p><a href="/api/runs/${run.id}">Download JSON</a></p>
    <h3>README badge</h3><img width="204" height="24" src="/badge/${run.id}.svg" alt="ToolBridge Doctor checks passed">
    <pre>${esc(`[![ToolBridge Doctor](${origin}/badge/${run.id}.svg)](${origin}/runs/${run.id})`)}</pre></section>`,
  );
}

export function badge(run: PublicRun) {
  const count = `${passed(run.report.results)}/${run.report.results.length} checks`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="204" height="24" role="img" aria-label="ToolBridge Doctor: ${count}">
  <rect width="204" height="24" rx="4" fill="#183333"/><path d="M117 0h83a4 4 0 0 1 4 4v16a4 4 0 0 1-4 4h-83Z" fill="#24735e"/>
  <g fill="white" text-anchor="middle" font-family="Verdana,sans-serif" font-size="10"><text x="58" y="16">ToolBridge Doctor</text><text x="160" y="16">${count}</text></g></svg>`;
}

export const stylesheet = `
:root{color-scheme:dark;font-family:system-ui,sans-serif;background:#0b1518;color:#e5eeed;--muted:#a9bdbc;--border:#2a3b41;--mint:#92ebca;--card:#122125}
*{box-sizing:border-box}body{margin:0;line-height:1.55}a{color:var(--mint);text-underline-offset:3px}a:hover{text-decoration-thickness:2px}
.shell{max-width:1136px;margin:auto;padding-inline:28px}main{padding-bottom:50px}.mast{border-bottom:1px solid var(--border);background:#0e1b1f}.mast-inner{display:flex;justify-content:space-between;align-items:center;gap:20px;min-height:65px}.brand{font-size:18px;color:#fff;text-decoration:none;font-weight:600;white-space:nowrap}.brand strong{color:var(--mint)}.mark{display:inline-grid;place-items:center;width:30px;height:30px;margin-right:4px;background:#204438;border-radius:7px;color:var(--mint);font-size:24px;line-height:1}.mast nav{display:flex;gap:24px}.mast nav a{font-size:14px;color:#c1d3d0;text-decoration:none}
.hero{padding:44px 0 25px;display:grid;grid-template-columns:1fr auto;gap:12px 40px;align-items:center}.hero h1{font-size:clamp(2.3rem,6vw,4.3rem);line-height:.99;letter-spacing:-.055em;margin:0;font-weight:750}.hero p{grid-column:1;margin:6px 0 0;color:var(--muted);max-width:55ch}.hero.compact{display:block}.hero.compact h1{font-size:clamp(1.8rem,5vw,3.4rem);margin:15px 0;overflow-wrap:anywhere}
.stats{grid-column:2;grid-row:1/span 2;display:flex;gap:0;border:1px solid var(--border);border-radius:10px;margin:0;background:var(--card)}.stats div{display:flex;flex-direction:column-reverse;padding:14px 20px}.stats div+div{border-left:1px solid var(--border)}.stats dd{margin:0;color:var(--mint);line-height:1.12;font-size:31px;font-weight:650;font-variant-numeric:tabular-nums}.stats dt{color:var(--muted);font-size:12px;margin-top:5px;white-space:nowrap}
.filters{display:flex;align-items:end;flex-wrap:wrap;gap:12px;padding:12px 0}.filters label{display:grid;gap:4px;font-size:13px;color:var(--muted)}input,button{font:inherit;padding:7px 12px;height:40px;border-radius:6px;border:1px solid #41575b}input{background:#121f23;width:min(235px,75vw);color:#eef9f5}button{background:var(--mint);color:#102b26;font-weight:750;border-color:var(--mint);cursor:pointer}.guide{font-size:13px;color:var(--muted);margin:2px 0 18px}
.card{background:var(--card);border:1px solid var(--border);border-radius:10px;margin-bottom:14px;overflow:hidden}.card-head{display:flex;align-items:baseline;gap:10px 24px;flex-wrap:wrap;padding:13px 18px}.card h2{font-size:17px;margin:0}.card-head p{color:var(--muted);font-size:13px;margin:0}.card-head p span{padding-inline:4px}.table-scroll{overflow-x:auto}table{width:100%;border-collapse:collapse;text-align:left}td,th{padding:9px 14px;border-top:1px solid var(--border);font-size:13px;vertical-align:top}thead th{background:#192b30;font-weight:600;color:#c4d3d2;white-space:nowrap}tbody th{font-weight:540}tbody tr:hover{background:#192a2e}td:first-child,th:first-child{padding-left:18px}.arrow{font-size:11px;margin-left:3px}.count{font-weight:720;font-variant-numeric:tabular-nums;white-space:nowrap}.total,small,.muted{color:var(--muted)}.mixed{color:#f0d190}.good{color:var(--mint)}.regression{font-weight:720;color:#ffad9b;white-space:nowrap}.empty,.metadata{padding:18px}.metadata dd{margin:0 0 9px;overflow-wrap:anywhere}.metadata dt{color:var(--muted);font-size:13px}summary{color:var(--mint);cursor:pointer;white-space:nowrap}details ul{padding-left:18px;min-width:180px}pre{overflow-x:auto;padding:10px;background:#0b1518}code,pre{font-family:ui-monospace,monospace}
@media(max-width:740px){.hero{display:block}.hero p{margin-top:16px}.stats{display:inline-flex;margin-top:20px}.stats div{padding:11px 14px}.shell{padding-inline:17px}.mast nav{gap:12px}}
@media(max-width:360px){.mast-inner{flex-wrap:wrap;padding-block:10px;gap:6px}.stats div{padding-inline:10px}}
`;
