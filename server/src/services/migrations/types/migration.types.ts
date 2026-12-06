/**
 * Type definitions for migration operations.
 */

export interface MigrationOptions {
  tables?: string[]; // if omitted, migrate all tables
  batchSize?: number; // rows per INSERT batch (default 500)
  /**
   * PostgreSQL to PostgreSQL only: the target login owns every copied object, instead
   * of the source owners (whose roles must then exist on the target). Code written by
   * any source role then runs with the target login's rights: for trusted sources only.
   */
  targetOwnsObjects?: boolean;
  onProgress?: (info: MigrationProgressInfo) => void;
}

export interface MigrationProgressInfo {
  currentTable: string;
  tablesCompleted: number;
  tableCount: number;
  rowsMigrated: number;
  progress: number; // 0-100
}

export interface ColumnMeta {
  name: string;
  type: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  extra: string;
  length?: number;
}

export interface TableMeta {
  name: string;
  columns: ColumnMeta[];
}
