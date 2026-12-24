import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _feishuInternal } from '../lib/feishu.mjs'

test('提权卷影脚本带 UTF-8 BOM，中文用户名路径不被 Windows PowerShell 解坏', () => {
  // Windows PowerShell 5.1 读无 BOM 的 .ps1 会按系统 ANSI（中文系统 GBK）解码；
  // 用户名是中文时路径里的 UTF-8 字节会变成乱码，卷影脚本找不到源文件。
  const source = 'C:\\Users\\张三\\AppData\\Roaming\\LarkShell\\aha\\users\\133c\\profile_explorer\\Network\\Cookies'
  const destination = join(tmpdir(), '快照', 'Cookies-abcd')
  const content = _feishuInternal.ps1WithBom(_feishuInternal.shadowScript(source, destination))
  assert.equal(content.charCodeAt(0), 0xfeff)

  const dir = mkdtempSync(join(tmpdir(), 'feishu-bom-'))
  const file = join(dir, 'vss.ps1')
  writeFileSync(file, content, 'utf8')
  const raw = readFileSync(file)
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], '文件头应是 UTF-8 BOM')
  assert.ok(raw.toString('utf8').includes('张三'), '中文路径应完整保留')
  assert.ok(raw.toString('utf8').includes('ClientAccessible'), '应还是卷影副本脚本')
})

test('卷影脚本里的单引号会被转义，路径不会截断脚本', () => {
  const script = _feishuInternal.shadowScript("C:\\Users\\o'brien\\Cookies", 'C:\\tmp\\out')
  assert.ok(script.includes("C:\\Users\\o''brien\\Cookies"))
})
