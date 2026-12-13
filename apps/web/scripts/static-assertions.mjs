#!/usr/bin/env node
/**
 * Accessibility-focused static assertions for the Stage-4 operator
 * dashboard (ADR-0010 D6). Structural checks on the page source and the
 * control-page stylesheet: landmarks, labeled inputs, native
 * confirmation, tabular data styling, 44px targets, visible focus — and
 * the hard "never" list (client storage, gradients, unbounded animation, h-screen,
 * arbitrary z-index). Exits non-zero on the first violation.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));
const landing = readFileSync(join(root, "../app/page.tsx"), "utf8");
const page = readFileSync(join(root, "../app/projects/[id]/page.tsx"), "utf8");
const css = readFileSync(join(root, "../app/globals.css"), "utf8");
const worker = readFileSync(join(root, "../src/index.ts"), "utf8");
const wrangler = readFileSync(join(root, "../wrangler.jsonc"), "utf8");

let failures = 0;

function check(name, ok) {
  if (ok) {
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}`);
    failures += 1;
  }
}

// --- Static-export landing -----------------------------------------------
check("landing performs no build-time API fetch", !landing.includes("fetch(") && !landing.includes("localhost:8787") && !landing.includes("revalidate: 0"));
check("landing automatically opens the default project", landing.includes("window.location.replace(DEFAULT_PROJECT_PATH)") && landing.includes('const DEFAULT_PROJECT_PATH = "/projects/demo/"'));
check("landing retains a visible project link", landing.includes("href={DEFAULT_PROJECT_PATH}") && landing.includes("Open project"));

// --- Landmarks and semantics ---------------------------------------------
check("page renders a <main> landmark", page.includes("<main"));
check("each conditional page state defines one h1", (page.match(/<h1/g) ?? []).length === 2 && page.includes("connect-heading") && page.includes("page-title"));
check("headings use text-balance classes", page.includes("ctl-h1") && page.includes("ctl-h2"));
check("copy uses text-pretty classes", page.includes("ctl-copy"));
check("tables carry captions and scoped headers", page.includes("<caption>") && page.includes('scope="col"') && page.includes('scope="row"'));
check("data cells use tabular-nums", css.includes("font-variant-numeric: tabular-nums;"));

// --- Forms and labels -----------------------------------------------------
check("every form control has a label", !/<(input|textarea|select)(?![^>]*id=)/.test(page.replace(/<input[^>]*type="(submit|button)"/g, "")));
check("labels reference inputs via htmlFor", /<label htmlFor=/.test(page));
check("errors are adjacent and announced (role=alert)", page.includes('role="alert"'));
check("empty states provide one clear action", page.includes("Clear filters") && page.includes("Sign in with another account"));

// --- Targets, focus, confirmation ----------------------------------------
check("44px minimum targets for buttons and inputs", css.includes("min-height: 44px;"));
check("visible focus outlines", css.includes(":focus-visible") && css.includes("outline: 2px solid"));
check("destructive actions use a native confirmation form", page.includes("ctl-confirm") && page.includes("Confirm "));
check("confirmation requires a bounded reason", page.includes('maxLength={280}') && page.includes("required"));

// --- Hard "never" list ----------------------------------------------------
check("no client storage APIs", !/localStorage|sessionStorage|document\.cookie|indexedDB/.test(page));
check("no secrets in client source", !/Bearer asr_/.test(page));
check("no dashboard admin-key input", !page.includes("Admin API key") && !page.includes('id="api-key"'));
check("dashboard requests carry no browser Authorization header", !page.includes("authorization: `Bearer"));
check("motion is bounded and reduced-motion aware", !/animation|@keyframes/.test(css.slice(css.indexOf(".ctl-main"))) && css.includes("prefers-reduced-motion") && !/transition:[^;]*(background|color|width|height|all)/.test(css.slice(css.indexOf(".ctl-main"))));
check("no gradients on the control page", !/gradient/.test(css.slice(css.indexOf(".ctl-main"))));
check("no h-screen", !page.includes("h-screen") && !css.slice(css.indexOf(".ctl-main")).includes("100vh"));
check("no arbitrary z-index", !/z-index|z-\[/.test(css.slice(css.indexOf(".ctl-main"))));

// --- Functional (no mock-only controls) -----------------------------------
check("mutations call the same-origin dashboard API", page.includes("dashboardProjectBase") && page.includes("/admin"));
check("page automatically bootstraps an Access session", page.includes('fetch("/api/session"') && page.includes("useEffect"));
check("Worker reads Cloudflare Access identity", worker.includes("ctx.access?.getIdentity()"));
check("Worker strips browser credentials before proxying", worker.includes('headers.delete("authorization")'));
check("Wrangler uses a private named service binding", wrangler.includes('"entrypoint": "DashboardApi"') && wrangler.includes('"run_worker_first": ["/", "/api/*"]'));
check("Worker redirects the protected root to the default project", worker.includes('url.pathname === "/"') && worker.includes('new URL("/projects/demo/", url)'));
check("guardrail evidence table renders per-cohort data", page.includes("Per-cohort evidence"));
check("adaptive status and evidence are functional", page.includes("/adaptive") && page.includes("Holdout quality and total cost evidence"));
check("adaptive activation and revert require confirmation forms", page.includes("Confirm activation") && page.includes("Confirm adaptive revert"));
check("internal key ids are not rendered", !/acceptedByKeyId|retiredByKeyId|activatedByKeyId|actorKeyId/.test(page));
check("typed command examples are provided", page.includes("Typed API command examples") && page.includes("curl"));
check("agent setup is discoverable from settings", page.includes("Connect an agent") && page.includes("<AgentSetup"));

process.exit(failures === 0 ? 0 : 1);
