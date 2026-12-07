/**
 * 本机存储层的稳定错误码。
 *
 * 存储层的错误会冒泡到宿主日志与 CLI 的退出码，因此错误码必须是**稳定字符串**，
 * 错误消息里**不得**出现凭证、代理认证原值或任何敏感值（只允许出现键名与计数）。
 */

export type StorageErrorCode =
  /** 数据库文件路径不可用（目录不可创建、路径指向目录等）。 */
  | 'storage_path_invalid'
  /** 数据库打开失败。 */
  | 'storage_open_failed'
  /** 数据库已关闭。 */
  | 'storage_not_open'
  /** 迁移执行失败（SQL 错误、约束冲突等）。 */
  | 'storage_migration_failed'
  /** 普通 SQL 执行失败（约束冲突、类型错误等）。 */
  | 'storage_sql_error'
  /** 库里的版本高于本 runner 认识的最高版本。 */
  | 'storage_version_ahead'
  /** 库里的某个版本本 runner 完全不认识。 */
  | 'storage_unknown_version'
  /** 已应用版本的校验和与当前代码不一致。 */
  | 'storage_checksum_drift'
  /** `down` 目标版本非法。 */
  | 'storage_migration_target_invalid'
  /** 目标版本已经是当前版本（幂等 no-op）。 */
  | 'storage_already_at_version'
  /** 嵌套事务。 */
  | 'storage_nested_transaction'
  /** 写锁竞争超时。 */
  | 'storage_busy'
  /** 敏感键名被拒绝写入。 */
  | 'storage_sensitive_key_rejected'
  /** 敏感值被拒绝写入。 */
  | 'storage_sensitive_value_rejected'
  /** 入参不满足领域约束。 */
  | 'storage_invalid_argument'
  /** 检测到库文件里存在本应不入库的敏感值。 */
  | 'storage_secret_material_found';

export interface StorageErrorDetail {
  readonly [key: string]: string | number | boolean;
}

/**
 * 存储层错误。
 *
 * `message` 是**已脱敏**的短句：只描述「哪个键 / 哪个版本 / 哪张表」出问题，
 * 绝不回显被拒绝的值。
 */
export class StorageError extends Error {
  readonly code: StorageErrorCode;
  readonly detail: StorageErrorDetail;

  constructor(code: StorageErrorCode, message: string, detail: StorageErrorDetail = {}) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.detail = detail;
  }
}

export function isStorageError(value: unknown): value is StorageError {
  return value instanceof StorageError;
}

