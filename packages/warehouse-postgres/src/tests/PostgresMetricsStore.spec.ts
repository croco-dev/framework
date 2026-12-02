import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MRRMovement } from "@croco/metrics-core";
import {
  installPostgresMetricsSchema,
  installTimescaleMetricsSchema,
  type MetricsPostgresClient,
  migrateLegacyMetricsSchema,
  PostgresMetricsStore,
} from "../metrics";

describe("PostgresMetricsStore", () => {
  let db!: MetricsPostgresClient;
  let store!: PostgresMetricsStore;

  const movement: MRRMovement = {
    new: { amount: 1000, currency: "USD" },
    expansion: { amount: 0, currency: "USD" },
    contraction: { amount: 0, currency: "USD" },
    churned: { amount: 0, currency: "USD" },
    reactivation: { amount: 0, currency: "USD" },
    net: { amount: 1000, currency: "USD" },
  };

  beforeEach(() => {
    db = {
      query: vi.fn().mockResolvedValue({ rows: [] }),
    };
    store = new PostgresMetricsStore(db);
  });

  it("should atomically claim an event key before inserting a movement", async () => {
    await store.recordMRRMovement(
      "tenant-1",
      movement,
      new Date("2026-03-02T00:00:00.000Z"),
      "event-key-1",
    );

    expect(db.query).toHaveBeenCalledTimes(1);
    const [sql, params] = vi.mocked(db.query).mock.calls[0] ?? [];

    expect(sql).toContain("event_key");
    expect(sql).toContain("INSERT INTO mrr_movement_event_keys");
    expect(sql).toContain("FROM claim");
    expect(params).toEqual([
      "tenant-1",
      "event-key-1",
      new Date("2026-03-02T00:00:00.000Z"),
      1000,
      "USD",
      0,
      "USD",
      0,
      "USD",
      0,
      "USD",
      0,
      "USD",
      1000,
      "USD",
      ["event-key-1"],
      [],
    ]);
  });

  it("should check compatibility event keys before inserting a new primary key", async () => {
    await store.recordMRRMovement(
      "tenant-1",
      movement,
      new Date("2026-03-02T00:00:00.000Z"),
      "event-key-v2",
      ["event-key-v1"],
    );

    expect(db.query).toHaveBeenCalledTimes(1);
    const [sql, params] = vi.mocked(db.query).mock.calls[0] ?? [];

    expect(sql).toContain("SELECT DISTINCT candidate.event_key");
    expect(sql).toContain("FROM unnest($16::text[])");
    expect(sql).toContain("ORDER BY candidate.event_key");
    expect(sql).toContain("ON CONFLICT (tenant_id, event_key) DO NOTHING");
    expect(params).toEqual([
      "tenant-1",
      "event-key-v2",
      new Date("2026-03-02T00:00:00.000Z"),
      1000,
      "USD",
      0,
      "USD",
      0,
      "USD",
      0,
      "USD",
      0,
      "USD",
      1000,
      "USD",
      ["event-key-v2", "event-key-v1"],
      [],
    ]);
  });

  it("should normalize repeated compatibility keys inside the atomic claim", async () => {
    await store.recordMRRMovement(
      "tenant-1",
      movement,
      new Date("2026-03-02T00:00:00.000Z"),
      "event-key-v2",
      ["event-key-v2", "event-key-v1", "event-key-v1"],
    );

    const [sql, params] = vi.mocked(db.query).mock.calls[0] ?? [];

    expect(sql).toContain("SELECT DISTINCT candidate.event_key");
    expect(params?.[15]).toEqual(["event-key-v2", "event-key-v2", "event-key-v1", "event-key-v1"]);
  });

  it("checks historical primary keys without adding them to atomic claims", async () => {
    await store.recordMRRMovement(
      "tenant-1",
      movement,
      new Date("2026-03-02T00:00:00.000Z"),
      "current",
      ["churn"],
      ["legacy-timestamp"],
    );

    const [sql, params] = vi.mocked(db.query).mock.calls[0] ?? [];
    expect(sql).toContain("SELECT 1 FROM mrr_movements AS historical");
    expect(sql).toContain("historical.tenant_id = $1 AND historical.event_key = ANY($17::text[])");
    expect(params?.[15]).toEqual(["current", "churn"]);
    expect(params?.[16]).toEqual(["legacy-timestamp"]);
  });

  it("should keep legacy insert path when event key is omitted", async () => {
    await store.recordMRRMovement("tenant-1", movement, new Date("2026-03-02T00:00:00.000Z"));

    expect(db.query).toHaveBeenCalledTimes(1);
    const [sql, params] = vi.mocked(db.query).mock.calls[0] ?? [];

    expect(sql).not.toContain("event_key");
    expect(sql).not.toContain("ON CONFLICT");
    expect(params).toEqual([
      "tenant-1",
      new Date("2026-03-02T00:00:00.000Z"),
      1000,
      "USD",
      0,
      "USD",
      0,
      "USD",
      0,
      "USD",
      0,
      "USD",
      1000,
      "USD",
    ]);
  });

  it.each([
    ["PostgreSQL installer", installPostgresMetricsSchema],
    ["TimescaleDB installer", installTimescaleMetricsSchema],
    ["legacy migration", migrateLegacyMetricsSchema],
  ] as const)("does not take transaction ownership in the %s", async (_name, helper) => {
    await helper(db);

    const sql = vi
      .mocked(db.query)
      .mock.calls.map(([statement]) => statement)
      .join("\n");
    expect(sql).not.toMatch(/\b(?:BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK)\b/i);
  });

  it.each([
    ["PostgreSQL installer", installPostgresMetricsSchema],
    ["TimescaleDB installer", installTimescaleMetricsSchema],
    ["legacy migration", migrateLegacyMetricsSchema],
  ] as const)("adds the historical lookup index in the %s", async (_name, helper) => {
    await helper(db);
    const sql = vi
      .mocked(db.query)
      .mock.calls.map(([statement]) => statement)
      .join("\n");
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_mrr_movements_tenant_event_key\s+ON mrr_movements \(tenant_id, event_key\)\s+WHERE event_key IS NOT NULL/,
    );
  });

  it("calculates revenue retention and reports logo churn as unavailable with only aggregate data", async () => {
    vi.mocked(db.query)
      .mockResolvedValueOnce({
        rows: [
          {
            date: new Date("2026-03-01T00:00:00.000Z"),
            total_mrr_amount: 100000,
            total_mrr_currency: "USD",
            activeCustomers: 100,
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            new_mrr_amount: 15000,
            new_mrr_currency: "USD",
            expansion_mrr_amount: 8000,
            expansion_mrr_currency: "USD",
            contraction_mrr_amount: 2000,
            contraction_mrr_currency: "USD",
            churned_mrr_amount: 3000,
            churned_mrr_currency: "USD",
            reactivation_mrr_amount: 1000,
            reactivation_mrr_currency: "USD",
            net_mrr_amount: 19000,
            net_mrr_currency: "USD",
          },
        ],
      });

    const period = {
      from: new Date("2026-03-01T00:00:00.000Z"),
      to: new Date("2026-04-01T00:00:00.000Z"),
      granularity: "month" as const,
    };

    const result = await store.getRetentionMetrics("tenant-1", period);

    expect(result).toEqual({
      logoChurn: null,
      revenueChurn: 3,
      grr: 95,
      nrr: 103,
    });
  });

  it("should fall back to neutral retention values when baseline snapshot is missing", async () => {
    vi.mocked(db.query).mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });

    const period = {
      from: new Date("2026-03-01T00:00:00.000Z"),
      to: new Date("2026-04-01T00:00:00.000Z"),
      granularity: "month" as const,
    };

    const result = await store.getRetentionMetrics("tenant-1", period);

    expect(result).toEqual({
      logoChurn: null,
      revenueChurn: 0,
      grr: 100,
      nrr: 100,
    });
  });

  const currencyPeriod = {
    from: new Date("2026-03-01T00:00:00.000Z"),
    to: new Date("2026-04-01T00:00:00.000Z"),
    granularity: "month" as const,
  };

  function storedMovement(currency = "USD") {
    return {
      new_mrr_amount: "15000",
      new_mrr_currency: currency,
      expansion_mrr_amount: "8000",
      expansion_mrr_currency: currency,
      contraction_mrr_amount: "2000",
      contraction_mrr_currency: currency,
      churned_mrr_amount: "3000",
      churned_mrr_currency: currency,
      reactivation_mrr_amount: "1000",
      reactivation_mrr_currency: currency,
      net_mrr_amount: "19000",
      net_mrr_currency: currency,
    };
  }

  const currencyFailure = {
    code: "warehouse-postgres/metrics-currency-mismatch",
    extensions: {
      tenantId: "tenant-1",
      period: { from: "2026-03-01T00:00:00.000Z", to: "2026-04-01T00:00:00.000Z" },
      expectedCurrency: "USD",
      actualCurrency: "KRW",
    },
  };

  it.each(["expansion", "contraction", "churned", "reactivation", "net"] as const)(
    "rejects a stored %s currency mismatch even for zero amounts",
    async (field) => {
      vi.mocked(db.query).mockResolvedValueOnce({
        rows: [
          {
            ...storedMovement(),
            [`${field}_mrr_amount`]: "0",
            [`${field}_mrr_currency`]: "KRW",
          },
        ],
      });
      await expect(store.getMRRHistory("tenant-1", currencyPeriod)).rejects.toMatchObject({
        ...currencyFailure,
        extensions: { ...currencyFailure.extensions, movementIndex: 0, field },
      });
    },
  );

  it("rejects different currencies across stored movement rows", async () => {
    vi.mocked(db.query).mockResolvedValueOnce({ rows: [storedMovement(), storedMovement("KRW")] });
    await expect(store.getMRRHistory("tenant-1", currencyPeriod)).rejects.toMatchObject({
      ...currencyFailure,
      extensions: { ...currencyFailure.extensions, movementIndex: 1, field: "new" },
    });
  });

  it("rejects movement currency that differs from the starting snapshot", async () => {
    vi.mocked(db.query)
      .mockResolvedValueOnce({
        rows: [
          {
            date: "2026-03-01",
            total_mrr_amount: "100000",
            total_mrr_currency: "USD",
            activeCustomers: "100",
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [storedMovement("KRW")] });
    await expect(store.getRetentionMetrics("tenant-1", currencyPeriod)).rejects.toMatchObject({
      ...currencyFailure,
      extensions: { ...currencyFailure.extensions, movementIndex: 0, field: "new" },
    });
  });

  it("preserves neutral retention for a non-USD history without a baseline", async () => {
    vi.mocked(db.query)
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [storedMovement("KRW")] });
    await expect(store.getRetentionMetrics("tenant-1", currencyPeriod)).resolves.toEqual({
      logoChurn: null,
      revenueChurn: 0,
      grr: 100,
      nrr: 100,
    });
  });

  const zeroUsdBaseline = {
    date: "2026-03-01",
    total_mrr_amount: "0",
    total_mrr_currency: "USD",
    activeCustomers: "0",
  };

  it.each(["USD", "KRW"])(
    "returns neutral retention for %s movements after a stored 0 USD baseline",
    async (currency) => {
      vi.mocked(db.query)
        .mockResolvedValueOnce({ rows: [zeroUsdBaseline] })
        .mockResolvedValueOnce({ rows: [storedMovement(currency)] });

      await expect(store.getRetentionMetrics("tenant-1", currencyPeriod)).resolves.toEqual({
        logoChurn: null,
        revenueChurn: 0,
        grr: 100,
        nrr: 100,
      });
    },
  );

  it("rejects mixed-currency movement history even after a zero baseline", async () => {
    vi.mocked(db.query)
      .mockResolvedValueOnce({ rows: [zeroUsdBaseline] })
      .mockResolvedValueOnce({ rows: [storedMovement(), storedMovement("KRW")] });

    await expect(store.getRetentionMetrics("tenant-1", currencyPeriod)).rejects.toMatchObject({
      ...currencyFailure,
      extensions: { ...currencyFailure.extensions, movementIndex: 1, field: "new" },
    });
  });

  it("rejects negative churn in non-USD movement history after a zero baseline", async () => {
    vi.mocked(db.query)
      .mockResolvedValueOnce({ rows: [zeroUsdBaseline] })
      .mockResolvedValueOnce({
        rows: [{ ...storedMovement("KRW"), churned_mrr_amount: "-1" }],
      });

    await expect(store.getRetentionMetrics("tenant-1", currencyPeriod)).rejects.toMatchObject({
      code: "metrics-core/invalid-retention-movement",
    });
  });

  it("preserves non-USD baseline retention for an empty movement period", async () => {
    vi.mocked(db.query)
      .mockResolvedValueOnce({
        rows: [
          {
            date: "2026-03-01",
            total_mrr_amount: "100000",
            total_mrr_currency: "KRW",
            activeCustomers: "100",
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    await expect(store.getRetentionMetrics("tenant-1", currencyPeriod)).resolves.toEqual({
      logoChurn: null,
      revenueChurn: 0,
      grr: 100,
      nrr: 100,
    });
  });

  it("decodes PostgreSQL numeric and date strings into a typed snapshot", async () => {
    vi.mocked(db.query).mockResolvedValueOnce({
      rows: [
        {
          date: "2026-03-01",
          total_mrr_amount: "1000",
          total_mrr_currency: "USD",
          activeCustomers: "10",
        },
      ],
    });
    await expect(
      store.getSnapshot("tenant-1", new Date("2026-03-01T00:00:00.000Z")),
    ).resolves.toEqual({
      date: new Date("2026-03-01T00:00:00.000Z"),
      totalMRR: { amount: 1000, currency: "USD" },
      activeCustomers: 10,
    });
  });

  it.each(["9007199254740993", "not-a-number", "", "1.5"])(
    "rejects an invalid stored money amount %j",
    async (amount) => {
      vi.mocked(db.query).mockResolvedValueOnce({
        rows: [
          {
            date: new Date("2026-03-01T00:00:00.000Z"),
            total_mrr_amount: amount,
            total_mrr_currency: "USD",
            activeCustomers: 10,
          },
        ],
      });
      await expect(
        store.getSnapshot("tenant-1", new Date("2026-03-01T00:00:00.000Z")),
      ).rejects.toThrow();
    },
  );

  it("rejects an invalid stored snapshot date", async () => {
    vi.mocked(db.query).mockResolvedValueOnce({
      rows: [
        {
          date: "not-a-date",
          total_mrr_amount: "1000",
          total_mrr_currency: "USD",
          activeCustomers: 10,
        },
      ],
    });
    await expect(
      store.getSnapshot("tenant-1", new Date("2026-03-01T00:00:00.000Z")),
    ).rejects.toThrow();
  });
});
