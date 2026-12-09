export interface WarehousePostgresClient {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount?: number | null; command?: string }>;
}

/**
 * Supply the database completion tag when available, as pg does. An adapter
 * omitting tags must reject COMMIT if PostgreSQL rolled the transaction back.
 */
export interface WarehousePostgresConnection extends WarehousePostgresClient {
  /** Passing true must destroy the transport and prevent connection reuse, as pg.Pool does. */
  release(error?: Error | boolean): void;
}

export interface WarehousePostgresPool extends WarehousePostgresClient {
  /**
   * Readers require a finite deadline for acquiring a connection, including time
   * queued behind a busy pool. For pg.Pool, set connectionTimeoutMillis.
   */
  connect(): Promise<WarehousePostgresConnection>;
}
