import type {
  MetricWindow,
  PagePerformanceBrowserCoverage,
  PagePerformanceCoverage,
  WebVitalName,
} from "@croco/metrics-core";

export function performanceReportWindow(
  startedAt: number,
  now: number,
  minutes: number,
): MetricWindow {
  return {
    from: new Date(Math.max(startedAt, now - minutes * 60_000)).toISOString(),
    to: new Date(now + 1).toISOString(),
  };
}

export function createPerformanceCoverage(retentionMs: number, clock = Date.now) {
  const reports: (PagePerformanceBrowserCoverage & { receivedAt: number })[] = [];

  function prune(receivedAt: number) {
    let expired = 0;
    while (expired < reports.length && reports[expired].receivedAt < receivedAt - retentionMs)
      expired++;
    if (expired) reports.splice(0, expired);
  }

  return {
    record(coverage: PagePerformanceBrowserCoverage, previousDropped: number) {
      const receivedAt = clock();
      prune(receivedAt);
      const nextDropped = Math.max(previousDropped, coverage.dropped);
      reports.push({
        receivedAt,
        unsupported: coverage.unsupported,
        dropped: nextDropped - previousDropped,
      });
      return nextDropped;
    },
    summarize({ from, to }: MetricWindow, consentDenied: number): PagePerformanceCoverage {
      prune(clock());
      const start = Date.parse(from);
      const end = Date.parse(to);
      let dropped: number | null = null;
      let unsupported: Set<WebVitalName> | null = null;
      for (const report of reports) {
        if (report.receivedAt < start || report.receivedAt >= end) continue;
        dropped = (dropped ?? 0) + report.dropped;
        if (report.unsupported !== null) {
          unsupported ??= new Set();
          for (const name of report.unsupported) unsupported.add(name);
        }
      }
      return {
        source: dropped === null ? "unknown" : "observed",
        consentDenied,
        unsupported: unsupported === null ? null : [...unsupported],
        dropped,
      };
    },
  };
}
