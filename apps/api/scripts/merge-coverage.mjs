import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import libCoverage from "istanbul-lib-coverage";
import libReport from "istanbul-lib-report";
import reports from "istanbul-reports";

const { createCoverageMap } = libCoverage;
const { createContext } = libReport;

export const COVERAGE_THRESHOLDS = Object.freeze({
  statements: 83,
  branches: 75,
  functions: 85,
  lines: 86,
});

export function coverageFailures(summary, thresholds = COVERAGE_THRESHOLDS) {
  return Object.entries(thresholds)
    .filter(([metric, minimum]) => summary[metric].pct < minimum)
    .map(([metric, minimum]) => `${metric} ${summary[metric].pct}% < ${minimum}%`);
}

export async function mergeCoverage(root = process.cwd()) {
  const map = createCoverageMap({});
  for (const source of ["coverage/node/coverage-final.json", "coverage/workerd/coverage-final.json"]) {
    map.merge(JSON.parse(await readFile(new URL(source, `file://${root}/`), "utf8")));
  }

  const outputDirectory = fileURLToPath(new URL("coverage/combined/", `file://${root}/`));
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(
    new URL("coverage-final.json", `file://${outputDirectory}/`),
    `${JSON.stringify(map.toJSON())}\n`,
  );
  const context = createContext({ dir: outputDirectory, coverageMap: map });
  reports.create("text-summary").execute(context);
  reports.create("text").execute(context);
  reports.create("html").execute(context);

  const summary = map.getCoverageSummary().toJSON();
  await writeFile(
    new URL("coverage-summary.json", `file://${outputDirectory}/`),
    `${JSON.stringify({ total: summary }, null, 2)}\n`,
  );
  const failures = coverageFailures(summary);
  if (failures.length > 0) throw new Error(`coverage thresholds failed: ${failures.join(", ")}`);
  return summary;
}

if (process.argv[1] !== undefined && import.meta.url === new URL(process.argv[1], "file:").href) {
  mergeCoverage().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
