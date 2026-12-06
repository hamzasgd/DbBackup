import { engineFactory } from '../engines/engine.factory';
import { ConnectionConfig, DbInfo, TableInfo, ColumnInfo } from '../engines/base.engine';
import { prisma } from '../../config/database';
import { toEngineConfig, type StoredConnection } from '../engines/connection-config';
import { nodeTlsOptions } from '../engines/tls';
import { escapeIdentifierMySQL, escapeIdentifierPG } from './sync-utils';

// Column types and defaults below come from the SOURCE database catalog and are
// written into DDL that runs on the TARGET. Only built-in type names are copied
// (with an optional length, MySQL's unsigned/zerofill, PostgreSQL's time zone
// clause and an array suffix): a PostgreSQL user-defined type can be named
// anything, such as "int4 references accounts", so it becomes TEXT. Defaults
// are simple literals; a cast in one must name a built-in type as well.
// The patterns are written so every input can be matched only one way (no
// nested or overlapping quantifiers), which keeps matching linear-time.
const BASE_TYPES = new Set([
  // PostgreSQL
  'smallint', 'integer', 'int', 'int2', 'int4', 'int8', 'bigint', 'smallserial', 'serial', 'bigserial',
  'real', 'float4', 'float8', 'double precision', 'numeric', 'decimal', 'money', 'boolean', 'bool',
  'text', 'varchar', 'character varying', 'char', 'character', 'bpchar', 'name', 'citext', 'bytea',
  'date', 'time', 'timetz', 'timestamp', 'timestamptz', 'interval', 'time with time zone', 'time without time zone',
  'timestamp with time zone', 'timestamp without time zone', 'uuid', 'json', 'jsonb', 'xml',
  'inet', 'cidr', 'macaddr', 'macaddr8', 'bit', 'bit varying', 'varbit', 'tsvector', 'tsquery',
  'point', 'line', 'lseg', 'box', 'path', 'polygon', 'circle',
  // MySQL / MariaDB
  'tinyint', 'mediumint', 'float', 'double', 'dec', 'fixed', 'binary', 'varbinary',
  'tinytext', 'mediumtext', 'longtext', 'tinyblob', 'blob', 'mediumblob', 'longblob',
  'datetime', 'year', 'geometry', 'linestring', 'multipoint', 'multilinestring', 'multipolygon',
  'geometrycollection', 'inet4', 'inet6',
]);
const TYPE_SUFFIXES = new Set(['', 'unsigned', 'zerofill', 'unsigned zerofill', 'with time zone', 'without time zone']);
// name, then optionally (n[,m]) and words after it; "[]" is split off first
const TYPE_PARTS = /^([A-Za-z][A-Za-z0-9_ ]*)(?:(\(\s*\d+(?:\s*,\s*\d+)?\s*\))([A-Za-z ]*))?$/;
const SAFE_ENUM = /^(?:enum|set)\(\s*'(?:[^'\\]|'')*'(?:\s*,\s*'(?:[^'\\]|'')*')*\s*\)$/i;
const QUOTED_WITH_CAST = /^('(?:[^'\\]|'')*')(?:::(.+))?$/;
const SAFE_DEFAULTS = [
  /^-?\d+(\.\d+)?$/, // numbers
  /^(null|true|false|current_timestamp(\(\d\))?|current_date|current_time|now\(\)|localtimestamp)$/i,
];

const words = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();

/** The type when it is a built-in type name as described above, else null. */
export function builtInType(type: string): string | null {
  let t = String(type ?? '').trim();
  let array = '';
  if (t.endsWith('[]')) {
    array = '[]';
    t = t.slice(0, -2).trimEnd();
  }
  const m = TYPE_PARTS.exec(t);
  if (!m || !BASE_TYPES.has(words(m[1]))) return null;
  if (!TYPE_SUFFIXES.has(words(m[3] ?? ''))) return null;
  const suffix = words(m[3] ?? '');
  return `${m[1].trim()}${m[2] ? m[2].replace(/\s+/g, '') : ''}${suffix ? ` ${suffix}` : ''}${array}`;
}

function safeColumnType(type: string, targetType: string): string {
  const t = String(type ?? '').trim();
  const builtIn = builtInType(t);
  if (builtIn) return builtIn;
  if (targetType !== 'POSTGRESQL' && SAFE_ENUM.test(t)) return t;
  return 'TEXT';
}

export function safeDefault(value: string | null): string | null {
  if (value === null || value === undefined) return null;
  const v = String(value).trim();
  const quoted = QUOTED_WITH_CAST.exec(v);
  if (quoted) {
    if (quoted[2] === undefined) return v;
    const cast = builtInType(quoted[2]);
    return cast ? `${quoted[1]}::${cast}` : null;
  }
  return SAFE_DEFAULTS.some((re) => re.test(v)) ? v : null;
}

export interface ColumnMismatch {
  tableName: string;
  columnName: string;
  sourceType: string;
  targetType: string;
  sourceNullable: boolean;
  targetNullable: boolean;
  issue: string;
}

export interface TypeMismatch {
  tableName: string;
  columnName: string;
  sourceType: string;
  targetType: string;
  compatible: boolean;
  reason?: string;
}

export interface SchemaComparison {
  compatible: boolean;
  missingTables: string[];
  columnMismatches: ColumnMismatch[];
  typeMismatches: TypeMismatch[];
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export class SchemaValidatorService {
  /**
   * Compare schemas between source and target databases
   */
  async compareSchemas(
    sourceConfig: ConnectionConfig,
    targetConfig: ConnectionConfig,
    tables: string[]
  ): Promise<SchemaComparison> {
    const sourceEngine = engineFactory(sourceConfig);
    const targetEngine = engineFactory(targetConfig);

    // Get database info from both databases
    const sourceDbInfo = await sourceEngine.getDbInfo();
    const targetDbInfo = await targetEngine.getDbInfo();

    const missingTables: string[] = [];
    const columnMismatches: ColumnMismatch[] = [];
    const typeMismatches: TypeMismatch[] = [];

    // Determine which tables to check
    const tablesToCheck = tables.length > 0 
      ? tables 
      : sourceDbInfo.tables.map(t => t.name);

    // Check each table
    for (const tableName of tablesToCheck) {
      const sourceTable = sourceDbInfo.tables.find(t => t.name === tableName);
      const targetTable = targetDbInfo.tables.find(t => t.name === tableName);

      // Check if table exists in both databases
      if (!sourceTable) {
        continue; // Skip if table doesn't exist in source
      }

      if (!targetTable) {
        missingTables.push(tableName);
        continue;
      }

      // Compare columns
      this.compareTableColumns(
        sourceTable,
        targetTable,
        columnMismatches,
        typeMismatches
      );
    }

    const compatible = 
      missingTables.length === 0 &&
      columnMismatches.length === 0 &&
      typeMismatches.length === 0;

    return {
      compatible,
      missingTables,
      columnMismatches,
      typeMismatches,
    };
  }

  /**
   * Compare columns between source and target tables
   */
  private compareTableColumns(
    sourceTable: TableInfo,
    targetTable: TableInfo,
    columnMismatches: ColumnMismatch[],
    typeMismatches: TypeMismatch[]
  ): void {
    const tableName = sourceTable.name;

    // Check each source column
    for (const sourceCol of sourceTable.columns) {
      const targetCol = targetTable.columns.find(c => c.name === sourceCol.name);

      if (!targetCol) {
        columnMismatches.push({
          tableName,
          columnName: sourceCol.name,
          sourceType: sourceCol.type,
          targetType: 'MISSING',
          sourceNullable: sourceCol.nullable,
          targetNullable: false,
          issue: 'Column missing in target',
        });
        continue;
      }

      // Check nullable mismatch
      if (sourceCol.nullable !== targetCol.nullable) {
        columnMismatches.push({
          tableName,
          columnName: sourceCol.name,
          sourceType: sourceCol.type,
          targetType: targetCol.type,
          sourceNullable: sourceCol.nullable,
          targetNullable: targetCol.nullable,
          issue: 'Nullable constraint mismatch',
        });
      }

      // Check type compatibility
      const typeCompatibility = this.checkTypeCompatibility(
        sourceCol.type,
        targetCol.type
      );

      if (!typeCompatibility.compatible) {
        typeMismatches.push({
          tableName,
          columnName: sourceCol.name,
          sourceType: sourceCol.type,
          targetType: targetCol.type,
          compatible: false,
          reason: typeCompatibility.reason,
        });
      }
    }

    // Check for extra columns in target (not critical but worth noting)
    for (const targetCol of targetTable.columns) {
      const sourceCol = sourceTable.columns.find(c => c.name === targetCol.name);
      if (!sourceCol) {
        columnMismatches.push({
          tableName,
          columnName: targetCol.name,
          sourceType: 'MISSING',
          targetType: targetCol.type,
          sourceNullable: false,
          targetNullable: targetCol.nullable,
          issue: 'Extra column in target',
        });
      }
    }
  }

  /**
   * Check if two data types are compatible for synchronization
   */
  private checkTypeCompatibility(
    sourceType: string,
    targetType: string
  ): { compatible: boolean; reason?: string } {
    // Normalize types for comparison
    const normalizedSource = this.normalizeType(sourceType);
    const normalizedTarget = this.normalizeType(targetType);

    // Exact match
    if (normalizedSource === normalizedTarget) {
      return { compatible: true };
    }

    // Check compatible type mappings
    const compatibleMappings: Record<string, string[]> = {
      // Integer types
      'int': ['integer', 'int4', 'bigint', 'int8', 'smallint', 'int2', 'tinyint'],
      'integer': ['int', 'int4', 'bigint', 'int8', 'smallint', 'int2'],
      'bigint': ['int8', 'int', 'integer', 'int4'],
      'smallint': ['int2', 'int', 'integer', 'tinyint'],
      'tinyint': ['smallint', 'int2', 'int'],
      
      // String types
      'varchar': ['character varying', 'text', 'char', 'character'],
      'text': ['varchar', 'character varying', 'longtext', 'mediumtext'],
      'char': ['character', 'varchar', 'character varying'],
      
      // Decimal types
      'decimal': ['numeric', 'double', 'float', 'real'],
      'numeric': ['decimal', 'double', 'float'],
      'float': ['real', 'double', 'numeric', 'decimal'],
      'double': ['double precision', 'float', 'real'],
      
      // Date/Time types
      'datetime': ['timestamp', 'timestamp without time zone'],
      'timestamp': ['datetime', 'timestamp without time zone', 'timestamp with time zone'],
      'date': ['date'],
      'time': ['time', 'time without time zone'],
      
      // Boolean types
      'boolean': ['bool', 'tinyint(1)', 'bit(1)'],
      'bool': ['boolean', 'tinyint(1)', 'bit(1)'],
      
      // Binary types
      'blob': ['bytea', 'binary', 'varbinary'],
      'bytea': ['blob', 'binary', 'varbinary'],
    };

    // Check if types are in compatible mapping
    const compatibleTypes = compatibleMappings[normalizedSource];
    if (compatibleTypes && compatibleTypes.includes(normalizedTarget)) {
      return { compatible: true };
    }

    // Check reverse mapping
    const reverseCompatibleTypes = compatibleMappings[normalizedTarget];
    if (reverseCompatibleTypes && reverseCompatibleTypes.includes(normalizedSource)) {
      return { compatible: true };
    }

    return {
      compatible: false,
      reason: `Type mismatch: ${sourceType} is not compatible with ${targetType}`,
    };
  }

  /**
   * Normalize database type for comparison
   */
  private normalizeType(type: string): string {
    // Remove size specifications and convert to lowercase
    return type
      .toLowerCase()
      .replace(/\(.*?\)/g, '') // Remove parentheses and content
      .replace(/\s+unsigned/g, '') // Remove unsigned
      .replace(/\s+zerofill/g, '') // Remove zerofill
      .trim();
  }

  /**
   * Validate schema compatibility and return validation result
   */
  async validateSchemaCompatibility(
    comparison: SchemaComparison
  ): Promise<ValidationResult> {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Check for missing tables
    if (comparison.missingTables.length > 0) {
      errors.push(
        `Missing tables in target: ${comparison.missingTables.join(', ')}`
      );
    }

    // Check for column mismatches
    for (const mismatch of comparison.columnMismatches) {
      if (mismatch.issue === 'Column missing in target') {
        errors.push(
          `Table ${mismatch.tableName}: Column ${mismatch.columnName} missing in target`
        );
      } else if (mismatch.issue === 'Extra column in target') {
        warnings.push(
          `Table ${mismatch.tableName}: Extra column ${mismatch.columnName} in target`
        );
      } else if (mismatch.issue === 'Nullable constraint mismatch') {
        warnings.push(
          `Table ${mismatch.tableName}: Column ${mismatch.columnName} nullable mismatch (source: ${mismatch.sourceNullable}, target: ${mismatch.targetNullable})`
        );
      }
    }

    // Check for type mismatches
    for (const mismatch of comparison.typeMismatches) {
      errors.push(
        `Table ${mismatch.tableName}: Column ${mismatch.columnName} type incompatible (source: ${mismatch.sourceType}, target: ${mismatch.targetType})`
      );
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Create missing tables in target database using source schema
   */
  async createMissingTables(
    sourceConfig: ConnectionConfig,
    targetConfig: ConnectionConfig,
    tables: string[]
  ): Promise<void> {
    const sourceEngine = engineFactory(sourceConfig);
    const targetEngine = engineFactory(targetConfig);

    // Get source database info
    const sourceDbInfo = await sourceEngine.getDbInfo();

    // Filter to only the requested tables
    const tablesToCreate = sourceDbInfo.tables.filter(t => 
      tables.includes(t.name)
    );

    if (tablesToCreate.length === 0) {
      throw new Error('No tables found to create');
    }

    // Generate CREATE TABLE statements for each table
    for (const table of tablesToCreate) {
      const createTableSQL = this.generateCreateTableSQL(
        table,
        sourceConfig.type,
        targetConfig.type
      );

      // Execute the CREATE TABLE statement on target
      await this.executeSQL(targetConfig, createTableSQL);
    }
  }

  /**
   * Generate CREATE TABLE SQL statement
   */
  private generateCreateTableSQL(
    table: TableInfo,
    sourceType: string,
    targetType: string
  ): string {
    const columns = table.columns.map(col => {
      const columnDef = this.generateColumnDefinition(col, sourceType, targetType);
      return `  ${columnDef}`;
    }).join(',\n');

    // Get primary key columns
    // Names come from the source catalog: always quote them for the target dialect
    const q = targetType === 'POSTGRESQL' ? escapeIdentifierPG : escapeIdentifierMySQL;
    const pkColumns = table.columns
      .filter(col => col.isPrimaryKey)
      .map(col => q(col.name));

    let sql = `CREATE TABLE IF NOT EXISTS ${q(table.name)} (\n${columns}`;

    if (pkColumns.length > 0) {
      sql += `,\n  PRIMARY KEY (${pkColumns.join(', ')})`;
    }

    sql += '\n);';

    return sql;
  }

  /**
   * Generate column definition for CREATE TABLE
   */
  private generateColumnDefinition(
    column: ColumnInfo,
    sourceType: string,
    targetType: string
  ): string {
    // Convert type if needed
    const convertedType = safeColumnType(this.convertTypeForTarget(
      column.type,
      sourceType,
      targetType
    ), targetType);

    const q = targetType === 'POSTGRESQL' ? escapeIdentifierPG : escapeIdentifierMySQL;
    // PostgreSQL uses SERIAL instead of AUTO_INCREMENT (decided before building the
    // definition so a column name can never be rewritten by a string replace)
    const autoIncrement = Boolean(column.extra && column.extra.includes('auto_increment'));
    let def = `${q(column.name)} ${autoIncrement && targetType === 'POSTGRESQL' ? 'SERIAL' : convertedType}`;

    // Add NOT NULL constraint
    if (!column.nullable) {
      def += ' NOT NULL';
    }

    // Add default value if present
    // Only simple literal defaults are copied; expressions from the source are dropped
    const defaultValue = safeDefault(column.defaultValue);
    if (defaultValue !== null) {
      def += ` DEFAULT ${defaultValue}`;
    }

    // Add extra attributes (like AUTO_INCREMENT)
    if (autoIncrement && targetType !== 'POSTGRESQL') {
      def += ' AUTO_INCREMENT';
    }

    return def;
  }

  /**
   * Convert data type from source to target database
   */
  private convertTypeForTarget(
    sourceType: string,
    sourceDbType: string,
    targetDbType: string
  ): string {
    // If same database type, no conversion needed
    if (sourceDbType === targetDbType) {
      return sourceType;
    }

    const normalizedType = this.normalizeType(sourceType);

    // MySQL/MariaDB to PostgreSQL conversions
    if ((sourceDbType === 'MYSQL' || sourceDbType === 'MARIADB') && targetDbType === 'POSTGRESQL') {
      const conversionMap: Record<string, string> = {
        'int': 'INTEGER',
        'tinyint': 'SMALLINT',
        'smallint': 'SMALLINT',
        'mediumint': 'INTEGER',
        'bigint': 'BIGINT',
        'float': 'REAL',
        'double': 'DOUBLE PRECISION',
        'decimal': 'NUMERIC',
        'varchar': 'VARCHAR',
        'char': 'CHAR',
        'text': 'TEXT',
        'mediumtext': 'TEXT',
        'longtext': 'TEXT',
        'blob': 'BYTEA',
        'mediumblob': 'BYTEA',
        'longblob': 'BYTEA',
        'datetime': 'TIMESTAMP',
        'timestamp': 'TIMESTAMP',
        'date': 'DATE',
        'time': 'TIME',
        'boolean': 'BOOLEAN',
        'bool': 'BOOLEAN',
      };

      return conversionMap[normalizedType] || sourceType;
    }

    // PostgreSQL to MySQL/MariaDB conversions
    if (sourceDbType === 'POSTGRESQL' && (targetDbType === 'MYSQL' || targetDbType === 'MARIADB')) {
      const conversionMap: Record<string, string> = {
        'integer': 'INT',
        'int4': 'INT',
        'int2': 'SMALLINT',
        'int8': 'BIGINT',
        'smallint': 'SMALLINT',
        'bigint': 'BIGINT',
        'real': 'FLOAT',
        'double precision': 'DOUBLE',
        'numeric': 'DECIMAL',
        'character varying': 'VARCHAR',
        'character': 'CHAR',
        'text': 'TEXT',
        'bytea': 'BLOB',
        'timestamp': 'DATETIME',
        'timestamp without time zone': 'DATETIME',
        'timestamp with time zone': 'DATETIME',
        'date': 'DATE',
        'time': 'TIME',
        'time without time zone': 'TIME',
        'boolean': 'BOOLEAN',
        'bool': 'BOOLEAN',
      };

      return conversionMap[normalizedType] || sourceType;
    }

    // Default: return original type
    return sourceType;
  }

  /**
   * Execute SQL statement on target database
   */
  private async executeSQL(
    config: ConnectionConfig,
    sql: string
  ): Promise<void> {
    if (config.type === 'POSTGRESQL') {
      const { Pool } = await import('pg');
      const pool = new Pool({
        host: config.host,
        port: config.port,
        user: config.username,
        password: config.password ?? undefined,
        database: config.database,
        ssl: nodeTlsOptions(config),
      });

      try {
        await pool.query(sql);
      } finally {
        await pool.end();
      }
    } else if (config.type === 'MYSQL' || config.type === 'MARIADB') {
      const mysql2 = await import('mysql2/promise');
      const conn = await mysql2.createConnection({
        host: config.host,
        port: config.port,
        user: config.username,
        password: config.password ?? undefined,
        database: config.database,
        ssl: nodeTlsOptions(config, 'mysql2'),
      });

      try {
        await conn.query(sql);
      } finally {
        await conn.end();
      }
    } else {
      throw new Error(`Unsupported database type: ${config.type}`);
    }
  }

  /**
   * Get schema comparison for a sync configuration
   */
  async getSchemaComparison(configId: string): Promise<SchemaComparison> {
    // Fetch sync configuration with connections
    const syncConfig = await prisma.syncConfiguration.findUnique({
      where: { id: configId },
      include: {
        sourceConnection: true,
        targetConnection: true,
      },
    });

    if (!syncConfig) {
      throw new Error(`Sync configuration not found: ${configId}`);
    }

    // Convert Prisma connection to ConnectionConfig
    const sourceConfig = await this.prismaConnectionToConfig(syncConfig.sourceConnection);
    const targetConfig = await this.prismaConnectionToConfig(syncConfig.targetConnection);

    // Determine tables to compare
    const tables = syncConfig.includeTables.length > 0 
      ? syncConfig.includeTables 
      : [];

    // Compare schemas
    return this.compareSchemas(sourceConfig, targetConfig, tables);
  }

  /**
   * Convert Prisma connection model to ConnectionConfig
   */
  private prismaConnectionToConfig(connection: StoredConnection): Promise<ConnectionConfig> {
    return toEngineConfig(connection);
  }
}
