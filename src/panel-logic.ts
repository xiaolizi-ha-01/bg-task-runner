export type LogLineKind = 'error' | 'warning' | 'success' | 'normal'

const errorPattern = /\b(error|failed|fatal|exception|traceback)\b|error\s+\d+|错误|失败|找不到路径|no such file/i
const warningPattern = /\bwarning\b|警告/i
const successPattern = /\bMAKE_EXIT=0\b|\bexit\s+code:\s*0\b|\[\s*成功\s*\]|编译完成：成功|下载完毕|生成UFW文件.*成功/i

export function classifyLogLine(line: string): LogLineKind {
  if (!line.trim()) return 'normal'
  if (errorPattern.test(line)) return 'error'
  if (warningPattern.test(line)) return 'warning'
  if (successPattern.test(line)) return 'success'
  return 'normal'
}

export function isNearBottom(scrollTop: number, clientHeight: number, scrollHeight: number, threshold = 24): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold
}

export function formatDurationSeconds(startedAt: number, endedAt: number | null, now = Date.now()): string {
  const ms = Math.max(0, (endedAt ?? now) - startedAt)
  return Math.floor(ms / 1000) + ' 秒'
}

export function truncateCommandPreview(command: string, maxLength = 76): string {
  const singleLine = command.replace(/\s+/g, ' ').trim()
  return singleLine.length <= maxLength ? singleLine : singleLine.slice(0, maxLength - 1) + '…'
}
