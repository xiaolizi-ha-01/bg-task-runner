import { assert, test } from 'orca/testing'
import { classifyLogLine, formatDurationSeconds, isNearBottom, truncateCommandPreview } from './panel-logic'

test('classifies error, warning, success, and normal build log lines', () => {
  assert.equal(classifyLogLine('/usr/bin/sh: line 1: /opt/jieli/pi32v2/bin/clang: No such file or directory'), 'error')
  assert.equal(classifyLogLine('make: *** [pre_build] Error 127'), 'error')
  assert.equal(classifyLogLine('Push-Location : 找不到路径“C:\\work\\demo-app\\sdk\\sdk”'), 'error')
  assert.equal(classifyLogLine('C:\\JL\\pi32\\bin\\pi32v2-ld.exe: warning: LLVM gold plugin: stack size limit exceeded'), 'warning')
  assert.equal(classifyLogLine('MAKE_EXIT=0 | LOG=C:\\Temp\\build.log'), 'success')
  assert.equal(classifyLogLine('生成UFW文件 jl_isd.ufw 成功'), 'success')
  assert.equal(classifyLogLine('下载完毕。'), 'success')
  assert.equal(classifyLogLine('.[ 成功 ]'), 'success')
  assert.equal(classifyLogLine('+CC apps/common/audio/decode/decode.c'), 'normal')
  assert.equal(classifyLogLine('   '), 'normal')
})

test('detects bottom proximity accurately for smart auto-scroll follow', () => {
  assert.equal(isNearBottom(720, 280, 1000), true)
  assert.equal(isNearBottom(700, 280, 1000), true)
  assert.equal(isNearBottom(650, 280, 1000), false)
  assert.equal(isNearBottom(0, 280, 200), true)
})

test('formats task durations and single-line command previews', () => {
  assert.equal(formatDurationSeconds(1000, 76850), '75 秒')
  assert.equal(formatDurationSeconds(1000, null, 5500), '4 秒')
  assert.equal(truncateCommandPreview('Push-Location .\\sdk\n.\\.vscode\\winmk.bat clean\nPop-Location'), 'Push-Location .\\sdk .\\.vscode\\winmk.bat clean Pop-Location')
  assert.equal(truncateCommandPreview('a'.repeat(100), 10), 'aaaaaaaaa…')
})
