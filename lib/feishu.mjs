/**
 * 从飞书客户端里截取「豆包工作」的登录态。
 *
 * 为什么单独一层：飞书把豆包工作作为内嵌页面跑在自己的 Chromium 里，登录态是
 * 一整套 passport SSO 票据（`passport_access_token` + `passport_access_platform=feishu`
 * + `ttwid` + `x-flow-device-id` + `bd_sso_hi3jfd`），而不是网页版那对
 * `sessionid` / `sessionid_ss`。票据放在飞书自己的 profile 下：
 *
 *   %APPDATA%\LarkShell\aha\users\<hash>\profile_<scene>\Network\Cookies
 *
 * 三个必须解决的问题：
 *
 *  1. **飞书开着时 Cookies 被独占锁住**（EBUSY）。普通 open / copyFile 一律失败，
 *     连 SQLite 只读都打不开。唯一可靠的办法是走卷影副本（VSS）：对系统卷做一次
 *     快照，从快照里复制文件，锁对快照不生效。这条路不需要用户退出飞书。
 *
 *  2. **登录态可能在任何 profile 里**。`aha/users/<hash>/profile_main`、
 *     `profile_explorer`、老的 `Default` / `Profile N` 都可能。不能猜，得把所有
 *     Cookies 库都拿来解一遍，按「豆包票据的完整度」打分挑最好的那份。
 *
 *  3. **票据会轮换**。飞书开着的时候会定期刷新 ttwid / msToken，`passport_access_token`
 *     也可能被换掉。所以这里每次调用都重新读盘（只读一个几十 KB 的文件），
 *     上层只要在会话失效时再走一次 `load()` 就等于自动续期。
 */
import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { unprotect } from './dpapi.mjs'
import { readCookies } from './sqlite.mjs'
import { _internal } from './desktop.mjs'
import { DesktopSession } from './session.mjs'
import { ProviderError } from './errors.mjs'
import { loadAccount } from './vault.mjs'

const DPAPI_PREFIX = Buffer.from('DPAPI', 'ascii')

/** 飞书 / 豆包工作 的 User Data 根目录候选（按命中概率排序） */
export function feishuRootCandidates() {
  const home = homedir()
  const roaming = process.env.APPDATA || join(home, 'AppData', 'Roaming')
  const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  if (process.platform === 'win32') {
    return [
      join(roaming, 'LarkShell'),
      join(roaming, 'Feishu'),
      join(roaming, 'Lark'),
      join(local, 'Feishu'),
      join(local, 'Lark'),
      join(local, 'Doubao', 'User Data'),
      join(local, 'DoubaoWork', 'User Data'),
      join(roaming, 'Doubao', 'User Data'),
      join(roaming, 'DoubaoWork', 'User Data'),
    ]
  }
  if (process.platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support')
    return [join(support, 'LarkShell'), join(support, 'Feishu'), join(support, 'Lark'), join(support, 'Doubao')]
  }
  const config = process.env.XDG_CONFIG_HOME || join(home, '.config')
  return [join(config, 'LarkShell'), join(config, 'Feishu'), join(config, 'Lark'), join(config, 'Doubao')]
}

/** 在 User Data 根下找出所有 Cookies 库（含 Network/ 子目录的老新两种布局） */
async function findStores(root, depth = 0, out = []) {
  if (depth > 4) return out
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) }
  catch { return out }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name === 'Cache' || entry.name === 'Code Cache' || entry.name === 'GPUCache') continue
    const full = join(root, entry.name)
    if (entry.name === 'Network') {
      const candidate = join(full, 'Cookies')
      if (existsSync(candidate)) out.push(candidate)
      continue
    }
    if (existsSync(join(full, 'Cookies'))) out.push(join(full, 'Cookies'))
    await findStores(full, depth + 1, out)
  }
  return out
}

/* ------------------------------------------------------------------ 快照 */

/** 生成卷影副本脚本：对系统卷做快照，把被锁住的单文件复制出来 */
function shadowScript(source, destination) {
  const drive = source.slice(0, 2) // "C:"
  const quote = (s) => s.replace(/'/g, "''")
  return [
    "$ErrorActionPreference='Stop'",
    `$src='${quote(source)}'`,
    `$dst='${quote(destination)}'`,
    `$c=(Get-WmiObject -List Win32_ShadowCopy).Create('${drive}\\','ClientAccessible')`,
    'if($c.ReturnValue -ne 0){ exit 2 }',
    '$sc=Get-WmiObject Win32_ShadowCopy | Where-Object { $_.ID -eq $c.ShadowID }',
    'try{',
    // Copy-Item 不认 \\?\GLOBALROOT 前缀（会静默什么都不做），必须走 .NET
    '  [System.IO.File]::Copy($sc.DeviceObject + $src.Substring(2), $dst, $true)',
    '  if(-not (Test-Path $dst)){ exit 3 }',
    '} catch { exit 4 } finally { $sc.Delete() }',
  ].join('\n')
}

/**
 * 给 .ps1 加上 UTF-8 BOM。
 *
 * 提权那条路要把脚本落成文件再交给 powershell.exe -File 执行，而 Windows
 * PowerShell 5.1 读**没有 BOM** 的 .ps1 会按系统 ANSI（中文系统是 GBK）解码。
 * 脚本里嵌着 Cookies 的完整路径，用户名是中文时 UTF-8 字节会被解成乱码，
 * 路径对不上、复制失败——表现就是别人机器上「飞书登录点了没反应/登录不上」，
 * 开发机用户名是纯英文所以一直没复现。带 BOM 就一定按 UTF-8 读。
 */
export function ps1WithBom(script) {
  return `\uFEFF${script}`
}

/** 跑一段 PowerShell，非零退出即失败 */
function runPowerShell(script, timeout = 60_000) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout },
      (error) => (error ? reject(error) : resolve()),
    )
  })
}

/**
 * 用卷影副本把被独占锁住的文件复制出来（Windows）。
 *
 * 普通权限下 Win32_ShadowCopy.Create 会失败；首次登录（elevate=true）时
 * 再用管理员权限重试一次，桌面上会弹一个 UAC 确认框。只有首次登录会走这里，
 * 后台续期不会再弹。
 */
function shadowCopy(source, destination, elevate = false, workDir = '') {
  return runPowerShell(shadowScript(source, destination), 60_000).catch(async (error) => {
    if (!elevate || !workDir) throw error
    const scriptPath = join(workDir, `vss-${Date.now()}.ps1`)
    await writeFile(scriptPath, ps1WithBom(shadowScript(source, destination)), 'utf8')
    const quote = (s) => s.replace(/'/g, "''")
    const launcher = [
      "$ErrorActionPreference='Stop'",
      'try {',
      `  $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File','${quote(scriptPath)}') -PassThru -Wait`,
      '  exit $p.ExitCode',
      '} catch { exit 5 }',
    ].join('\n')
    return runPowerShell(launcher, 180_000)
  })
}

/**
 * 把 Cookies 库取一份可读快照。
 * 顺序：直接复制 → 直接读 → 卷影副本。前两条在飞书开着时必然 EBUSY，
 * 留着是为了飞书没开的时候少一次 WMI 调用。
 */
async function snapshotStore(source, workDir, elevate = false) {
  const snapshot = join(workDir, `Cookies-${createHash('sha1').update(source).digest('hex').slice(0, 8)}`)
  const lockCodes = new Set(['EBUSY', 'EPERM', 'EACCES'])
  const errors = []

  try {
    await copyFile(source, snapshot)
    return { snapshot, via: 'copy' }
  } catch (error) {
    errors.push(`copy:${error.code}`)
    if (!lockCodes.has(error.code)) throw error
  }
  try {
    await writeFile(snapshot, await readFile(source))
    return { snapshot, via: 'read' }
  } catch (error) {
    errors.push(`read:${error.code}`)
  }
  if (process.platform === 'win32') {
    try {
      await shadowCopy(source, snapshot, elevate, workDir)
      return { snapshot, via: 'vss' }
    } catch (error) {
      // execFile 的报错第一行是整条命令行，真正原因在 stderr 里且可能是本地编码；
      // 这里只留一句固定说明，具体原因由外层提示（管理员/退出飞书）给出。
      errors.push('vss:卷影副本创建失败（通常是缺少管理员权限）')
    }
  }
  const hint = process.platform === 'win32'
    ? '\n\n两条路：\n  1. 用管理员身份运行一次（读锁定文件需要卷影副本权限）；\n  2. 或者先退出飞书，再点一次「接入飞书」。'
    : '\n\n请先退出飞书客户端再重试。'
  throw new Error(`飞书正开着，Cookies 文件被独占（${errors.join(' / ')}）。${hint}`)
}

/* ------------------------------------------------------------------ 解密 */

let keyCache
async function masterKey(userDataDir) {
  if (keyCache?.dir === userDataDir) return keyCache.key
  const statePath = join(userDataDir, 'Local State')
  let state
  try { state = JSON.parse(await readFile(statePath, 'utf8')) }
  catch (cause) {
    if (cause.code === 'ENOENT') throw new Error(`${userDataDir} 下没有 Local State，不是有效的飞书数据目录。`)
    throw new Error(`读 ${statePath} 失败：${cause.message}`)
  }
  const encoded = state?.os_crypt?.encrypted_key
  if (!encoded) throw new Error('Local State 里没有 os_crypt.encrypted_key。')
  const raw = Buffer.from(encoded, 'base64')
  if (!raw.subarray(0, 5).equals(DPAPI_PREFIX)) throw new Error('encrypted_key 不是 DPAPI 格式。')
  const key = await unprotect(raw.subarray(5))
  if (key.length !== 32) throw new Error(`主密钥长度异常：${key.length} 字节。`)
  keyCache = { dir: userDataDir, key }
  return key
}

/* ---------------------------------------------------------------- 打分 */

/** 豆包票据的权重：能直接换出会话的排最前 */
const TICKET_WEIGHT = {
  passport_access_token: 100,
  sessionid: 90,
  sessionid_ss: 90,
  'x-flow-device-id': 20,
  ttwid: 20,
  msToken: 10,
  bd_sso_hi3jfd: 10,
  passport_csrf_token: 5,
}

/** 读一个库，解出所有豆包相关 Cookie */
async function cookiesFromStore(storePath, userDataDir, workDir, elevate = false) {
  const { snapshot, via } = await snapshotStore(storePath, workDir, elevate)
  for (const suffix of ['-wal', '-shm']) {
    try { await copyFile(`${storePath}${suffix}`, `${snapshot}${suffix}`) } catch { /* 没有就算了 */ }
  }
  const key = await masterKey(userDataDir)
  const { rows } = await readCookies(snapshot)

  const cookies = []
  for (const row of rows) {
    const host = String(row.host || '')
    if (!/(^|\.)doubao\.com$/.test(host) && !/(^|\.)bytedance\.com$/.test(host)) continue
    let value = String(row.value || '')
    if (!value && row.encrypted?.length) {
      for (const candidate of [host, host.replace(/^\./, ''), `.${host.replace(/^\./, '')}`]) {
        try {
          const decrypted = _internal.decryptValue(key, Buffer.from(row.encrypted), candidate)
          if (decrypted) { value = decrypted; break }
        } catch { /* 换下一个候选 */ }
      }
    }
    if (!value) continue
    // 摘要没剥干净的值会是二进制乱码，塞进 Cookie 头会让 fetch 直接报
    // “Header 'Cookie' has invalid value”。这里再兜一层，只接受可打印 ASCII。
    if (/[^\x20-\x7e]/.test(value)) continue
    cookies.push({
      name: String(row.name),
      value,
      domain: host.replace(/^\./, ''),
      path: row.path || '/',
      expires: row.expires || 0,
      secure: Boolean(row.secure),
      httpOnly: Boolean(row.httpOnly),
    })
  }
  return { cookies, via, snapshot }
}

function score(cookies) {
  let total = 0
  const names = new Set()
  for (const cookie of cookies) {
    if (names.has(cookie.name)) continue
    names.add(cookie.name)
    total += TICKET_WEIGHT[cookie.name] ?? 0
  }
  return total
}

/* ------------------------------------------------------------------ 入口 */

/**
 * 从飞书客户端读取豆包工作登录态。
 *
 * @param {object} options
 * @param {string} [options.userDataDir] 指定飞书 User Data 根（留空自动找）
 * @param {string} [options.profile] 指定 profile 子路径（留空自动挑票据最全的）
 * @param {boolean} [options.elevate] 首次登录时允许弹 UAC 用管理员权限建卷影副本
 * @returns {{profile, cookies, clientInfo, clientVersion, source, storePath, via}}
 */
export async function importFeishu({ userDataDir, profile, elevate = false } = {}) {
  const roots = userDataDir ? [userDataDir] : feishuRootCandidates()
  const workDir = await mkdtemp(join(tmpdir(), 'magpie-feishu-'))
  const attempts = []
  const candidates = []
  const unreadable = []

  try {
    // 先只找位置、不读内容，按修改时间从新到旧排好再读。
    // 一来「当前账号」本来就看最近被写过的那份；二来飞书开着时每读一个被锁的
    // 库就要弹一次 UAC，最新那份读到登录票据后就没必要再去翻旧账号的数据了
    // （旧机器上往往留着好几个历史 profile，每个都弹一遍 UAC 会把人劝退）。
    const plans = []
    for (const root of roots) {
      if (!existsSync(root)) continue
      const stores = await findStores(root)
      for (const store of stores) {
        // profile 过滤：允许用户只认某个子路径
        if (profile && profile !== 'auto' && !store.includes(profile)) continue
        let mtimeMs = 0
        try { mtimeMs = (await stat(store)).mtimeMs } catch { /* 取不到时间就算了 */ }
        plans.push({ root, store, mtimeMs })
      }
    }
    plans.sort((a, b) => b.mtimeMs - a.mtimeMs)

    const LOGIN_TICKETS = ['passport_access_token', 'sessionid', 'sessionid_ss']
    const hasLogin = (cookies) => cookies.some((cookie) => LOGIN_TICKETS.includes(cookie.name) && cookie.value)
    let newestLoginMs = -Infinity
    for (const plan of plans) {
      // 已经拿到一份带登录票据的，剩下的都比它旧（或同毫秒并列，仍需比较得分）
      if (plan.mtimeMs < newestLoginMs) break
      try {
        const { cookies, via } = await cookiesFromStore(plan.store, plan.root, workDir, elevate)
        const value = score(cookies)
        attempts.push(`${plan.store} → ${cookies.length} 条，得分 ${value}（${via}）`)
        if (cookies.length) candidates.push({ ...plan, cookies, via, score: value })
        if (hasLogin(cookies)) newestLoginMs = Math.max(newestLoginMs, plan.mtimeMs)
      } catch (error) {
        attempts.push(`${plan.store} → ${error.message}`)
        unreadable.push({ ...plan, error: String(error?.message || error).slice(0, 240) })
      }
    }

    if (!candidates.length) {
      throw new Error(
        '没在飞书里找到豆包工作的登录数据。已经找过这些位置：\n' +
        (attempts.length ? attempts.map((line) => `  ${line}`).join('\n') : '  （一个数据目录都没找到）') +
        '\n\n请确认：\n  1. 飞书已安装、已登录，并且打开过「豆包工作」页面；\n' +
        '  2. 如果飞书装在别处，把它的 User Data 目录填进来。',
      )
    }

    // 飞书是多账号布局（aha/users/<hash>），每个 profile 对应一份独立账号。
    // 用户要的是「当前登录的那个」，也就是最近被写过的那份，所以先按时间挑；
    // 同一毫秒级的并列再按票据完整度。只有一份带登录票据的都没有时才退回按分数挑。
    const withLogin = candidates.filter((one) => hasLogin(one.cookies))
    const pool = withLogin.length ? withLogin : candidates
    pool.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (b.score - a.score))
    const best = pool[0]
    const relative = best.store.slice(best.root.length + 1).replace(/[\\/](Network[\\/])?Cookies$/, '')
    const clientInfo = await readClientIdentity(dirname(best.store))

    return {
      profile: relative || 'auto',
      cookies: best.cookies,
      clientInfo,
      clientVersion: '',
      source: 'feishu',
      storePath: best.store,
      mtimeMs: best.mtimeMs,
      unreadable,
      via: best.via,
    }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

/** 设备标识：x-flow-device-id 就在 Cookie 里，web_id / tea_uuid 去 leveldb 捞 */
async function readClientIdentity(networkDir) {
  const profileDir = dirname(networkDir)
  const tokens = await findTeaCache(join(profileDir, 'Local Storage', 'leveldb'))
  return {
    deviceId: '',
    webId: tokens?.web_id != null ? String(tokens.web_id) : '',
    teaUuid: tokens?.user_unique_id != null ? String(tokens.user_unique_id) : '',
  }
}

/** 复用 desktop.mjs 里那段 leveldb 扫描 */
async function findTeaCache(dir) {
  try { return await _internal.findTeaCache(dir) } catch { return undefined }
}

/* ------------------------------------------------------------ 会话与续期 */

/**
 * 飞书源的会话。
 *
 * 和「从客户端读一次就存进保管库」的区别在于**续期**：
 *
 *  - 每 `FEISHU_TTL`（默认 10 分钟）重新走一次 `importFeishu()`，也就是重新做
 *    卷影副本读盘。飞书开着时 ttwid / msToken 会周期性轮换，`passport_access_token`
 *    也可能被换，重读一次就等于续上新的那套。
 *  - 服务端判 `login invalid` 时父类会把 `readyAt` 清零，下一次 `ready()` 立刻
 *    重读盘，不需要用户点任何东西。
 *  - 飞书关掉 / 卷影失败时回落到保管库里存的那份，凭据没过期就继续能用；
 *    这样「关掉飞书」不等于「插件失效」。
 */
const FEISHU_TTL = (() => {
  const raw = Number(process.env.DOUBAO_FEISHU_REFRESH_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 10 * 60_000
})()

export class FeishuSession extends DesktopSession {
  constructor(binding, options) {
    super(binding, options)
    this.elevateVss = Boolean(options?.elevateVss)
    this.lastImportAt = 0
    this.lastImportVia = ''
    this.lastImportError = ''
    this.lastImportMtime = 0
    this.lastImportUnreadable = []
  }

  /** 每次都实时读飞书；读不到再退回保管库 */
  async load() {
    const uid = this.binding.uid || this.uid
    try {
      const live = await importFeishu({
        userDataDir: this.binding.userDataDir || undefined,
        profile: this.binding.profile && this.binding.profile !== 'auto' ? this.binding.profile : undefined,
        // 只在本次会话还没登录成功时允许弹 UAC；登录成功后的 10 分钟续期不再弹。
        elevate: this.elevateVss && !this.uid,
      })
      this.lastImportAt = Date.now()
      this.lastImportVia = live.via
      this.lastImportError = ''
      this.lastImportMtime = live.mtimeMs || 0
      this.lastImportUnreadable = live.unreadable || []
      // profile 只用于展示，真实位置每次都可能是不同的 profile
      this.profile = live.profile
      const newerUnreadable = (live.unreadable || []).some((one) => one.mtimeMs > (live.mtimeMs || 0))
      if (uid && newerUnreadable) {
        // 当前飞书 profile 读不到（多半被占用且没有管理员权限）时，
        // 不能拿别的旧账号票据冒充当前账号；已经登录过就直接用保管库那份。
        try {
          const saved = await loadAccount(uid)
          this.lastImportError = '当前飞书 profile 读不到，已回落到保管库凭据'
          return {
            profile: saved.profile || 'vault',
            cookies: saved.cookies,
            clientInfo: saved.clientInfo,
            clientVersion: saved.clientVersion,
            source: 'vault',
          }
        } catch { /* 没存过就继续用 live，让认证阶段给出明确错误 */ }
      }
      return live
    } catch (error) {
      this.lastImportError = String(error?.message || error).slice(0, 400)
      if (!uid) throw error
      const saved = await loadAccount(uid)
      this.lastImportMtime = 0
      this.lastImportUnreadable = []
      return {
        profile: saved.profile || 'vault',
        cookies: saved.cookies,
        clientInfo: saved.clientInfo,
        clientVersion: saved.clientVersion,
        source: 'vault',
      }
    }
  }

  /**
   * 现在选的是旧 profile、而更新的 profile 读不到时，把登录失败翻译成能照做的提示。
   * 典型场景：飞书开着，最新 profile 的 Cookies 被独占锁住，卷影副本又没有管理员权限，
   * 插件退回到了另一份旧账号的凭据，passport 报 access_token_error。
   */
  async initialize(signal) {
    try {
      await super.initialize(signal)
    } catch (error) {
      if (error?.signIn) {
        const newer = [...this.lastImportUnreadable]
          .filter((one) => one.mtimeMs > this.lastImportMtime)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
        if (newer) {
          throw new ProviderError(
            '飞书当前在用的账号数据读不到：飞书正在运行，Cookies 被独占，而插件没有管理员权限创建卷影副本。' +
            '请完全退出飞书（包括托盘图标）后再点一次「接入飞书」，或右键以管理员身份运行 magpie 后重试。',
            401, 'sign_in_expired', { signIn: 'expired' },
          )
        }
      }
      throw error
    }
  }

  /** 比父类更长的 TTL：读一次卷影要 2~3 秒，不该每 60 秒来一遍 */
  async ready(signal) {
    signal?.throwIfAborted()
    if (this.readyAt && Date.now() - this.readyAt < FEISHU_TTL) return
    this.pending ??= this.initialize(signal).finally(() => { this.pending = undefined })
    await this.pending
    signal?.throwIfAborted()
  }

  /** 诊断用：这次会话的凭据是从哪来的、什么时候取的 */
  get importState() {
    return {
      at: this.lastImportAt ? new Date(this.lastImportAt).toISOString() : '',
      via: this.lastImportVia,
      ttl: FEISHU_TTL,
      error: this.lastImportError,
    }
  }
}

export const _feishuInternal = { findStores, snapshotStore, cookiesFromStore, score, shadowCopy, shadowScript, ps1WithBom }
