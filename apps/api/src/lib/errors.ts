export interface ErrorPayload {
  error: { code: string; message: string; details?: unknown };
}

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const ERROR_MESSAGES: Record<string, string> = {
  UNAUTHENTICATED: '请先登录',
  FORBIDDEN: '无权执行该操作',
  CSRF_HEADER_MISSING: '缺少必要的请求头',
  REGISTRATION_CLOSED: '注册已关闭',
  INVITE_CODE_INVALID: '邀请码无效',
  INVALID_CREDENTIALS: '用户名或密码错误',
  VALIDATION_ERROR: '请求参数不合法',
  NOT_FOUND: '资源不存在',
  NO_UNSEEN_WORDS: '当前词库没有未学习的单词',
  LEARN_FLOW_INCOMPLETE: '请先完成当前学习流程',
  EMPTY_REVIEW_POOL: '暂无可复习的单词',
  NO_DUE_WORDS: '当前没有到期的抗遗忘单词',
  SESSION_EXPIRED: '该会话已过期，请重新开始',
  INVALID_PHASE: '当前阶段不允许该操作',
  ALREADY_DECIDED: '该单词已判定',
  NOTHING_TO_UNDO: '没有可撤销的判定',
  NOTHING_TO_LEARN: '没有需要识记的单词',
  NOT_ALL_ANSWERED: '还有单词未作答',
  NOT_ALL_HEARD: '还有单词未听音',
  SCREENING_FULL: '已选满 45 个不认识的单词',
  WORD_NOT_IN_SESSION: '单词不在当前会话中',
  WORD_NOT_FOUND: '未找到该单词',
  AUDIO_UNAVAILABLE: '暂无可用发音',
  NO_WORDS_TO_PRINT: '当天没有可打印的单词',
  BANK_NOT_FOUND: '词库不存在',
  WORD_BOOK_NOT_FOUND: '词库不存在',
  WORD_BOOK_DOWNLOAD_FAILED: '词库下载失败，请稍后重试',
  WORD_BOOK_INVALID: '词库文件校验失败',
  MANIFEST_UNAVAILABLE: '词库清单暂不可用',
  WORD_BOOK_IN_PROGRESS: '词库正在下载，请稍后重试',
  CUSTOM_BANK_NOT_FOUND: '自建词库不存在',
  CUSTOM_BANK_LIMIT: '自建词库数量已达上限',
  CUSTOM_BANK_WORD_LIMIT: '词库单词数量已达上限',
  BANK_HAS_ACTIVE_SESSION: '该词库还有进行中的学习，请先完成或退出',
  DUPLICATE_WORD: '词库中已存在该单词',
  IMPORT_INVALID: '导入内容无法解析',
  IMPORT_TOO_LARGE: '导入内容过大',
  PDF_UNAVAILABLE: 'PDF 服务暂不可用',
  INTERNAL_ERROR: '服务器内部错误',
  ADMIN_REQUIRED: '仅管理员账号可执行该操作',
  ACCOUNT_DISABLED: '账号已被禁用，请联系管理员',
  MAINTENANCE_MODE: '站点正在维护中，请稍后再试',
  FEATURE_DISABLED: '该功能已关闭',
  USER_NOT_FOUND: '用户不存在',
  SELF_PROTECTED: '不能对当前登录的管理员账号执行该操作',
  LAST_ADMIN_REQUIRED: '至少需要保留一个可用的管理员账号',
  INVALID_TIMEZONE: '时区无效',
  USERNAME_TAKEN: '用户名已被占用',
  AI_DEFAULT_NOT_CONFIGURED: '站点尚未配置可用的默认 AI 服务',
  AI_UPSTREAM_FAILED: 'AI 服务暂时不可用，请稍后重试',
  AI_UPSTREAM_TIMEOUT: 'AI 服务响应超时，请稍后重试',
  IMAGE_TOO_LARGE: '图片过大，请压缩后重试',
};

export function appError(status: number, code: string, message?: string, details?: unknown): AppError {
  return new AppError(status, code, message ?? ERROR_MESSAGES[code] ?? '请求失败', details);
}

export function errorBody(code: string, message: string, details?: unknown): ErrorPayload {
  const error: { code: string; message: string; details?: unknown } = { code, message };
  if (details !== undefined) error.details = details;
  return { error };
}

export function errorBodyFromAppError(err: AppError): ErrorPayload {
  return errorBody(err.code, err.message, err.details);
}
