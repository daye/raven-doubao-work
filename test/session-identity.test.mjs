import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DesktopSession, _internal } from '../lib/session.mjs'

process.env.DOUBAO_WORK_CACHE = mkdtempSync(join(tmpdir(), 'doubao-identity-'))

/**
 * 造一个只跑到「补齐设备标识」为止的会话。
 *
 * 这里不打任何上游：load / passport / launch 全部替换成固定返回，
 * 只验证 initialize 里那段补标识的逻辑。
 */
function sessionWith({ cookies, clientInfo = {}, launch = {} }) {
  const session = new DesktopSession({ uid: 'u1' }, {
    importer: async () => ({ profile: 'test', cookies, clientInfo, clientVersion: '' }),
  })
  session.json = async (path) => {
    if (path === '/passport/account/info/v2/') return { user_id_str: 'u1', screen_name: '测试' }
    if (path === '/alice/user/launch') return launch
    throw new Error(`unexpected ${path}`)
  }
  return session
}

const cookie = (name, value) => ({ name, value, domain: 'doubao.com', path: '/', expires: 0, secure: true })

test('fp 从 Cookie 里的 s_v_web_id 补齐（飞书 / 客户端两条路以前是空的）', async () => {
  // 网页每次 /chat/completion 都带 fp=verify_xxx。粘贴 Cookie 那条路会填，
  // 飞书和客户端走 readClientIdentity，只捞三个数字 id，fp 一直是空的。
  const session = sessionWith({
    cookies: [cookie('sessionid', 's'), cookie('s_v_web_id', 'verify_abc_def')],
    clientInfo: { deviceId: '1', webId: '1', teaUuid: '1' },
    launch: { config: { web_id: '1' } },
  })
  await session.ready()
  assert.equal(session.clientInfo.fingerprint, 'verify_abc_def')
  const url = new URL(session.buildUrl('/chat/completion'))
  assert.equal(url.searchParams.get('fp'), 'verify_abc_def')
})

test('Cookie 里没有 s_v_web_id 时不发 fp，不伪造', async () => {
  const session = sessionWith({
    cookies: [cookie('sessionid', 's')],
    clientInfo: { deviceId: '2', webId: '2', teaUuid: '2' },
    launch: { config: { web_id: '2' } },
  })
  await session.ready()
  assert.equal(session.clientInfo.fingerprint, undefined)
  const url = new URL(session.buildUrl('/chat/completion'))
  assert.equal(url.searchParams.get('fp'), null)
})

test('已经有 fingerprint 时不被 Cookie 覆盖', async () => {
  const session = sessionWith({
    cookies: [cookie('sessionid', 's'), cookie('s_v_web_id', 'verify_from_cookie')],
    clientInfo: { deviceId: '3', webId: '3', teaUuid: '3', fingerprint: 'verify_kept' },
    launch: { config: { web_id: '3' } },
  })
  await session.ready()
  assert.equal(session.clientInfo.fingerprint, 'verify_kept')
})

test('launch 下发的 web_id 补齐三个数字标识', async () => {
  const session = sessionWith({
    cookies: [cookie('sessionid', 's')],
    clientInfo: {},
    launch: { config: { web_id: '7701577744011183625', ttwid: 'ttwid-from-launch' } },
  })
  await session.ready()
  assert.equal(session.clientInfo.webId, '7701577744011183625')
  assert.equal(session.clientInfo.deviceId, '7701577744011183625')
  assert.equal(session.clientInfo.teaUuid, '7701577744011183625')
  assert.equal(session.clientInfo.ttwid, 'ttwid-from-launch')
})

test('Jar 按域名和过期时间挑 Cookie', () => {
  const jar = _internal.Jar.from([
    cookie('sessionid', 'a'),
    { ...cookie('expired', 'x'), expires: Math.floor(Date.now() / 1000) - 60 },
    { ...cookie('other', 'y'), domain: 'bytedance.com' },
  ])
  const header = jar.headerFor('https://www.doubao.com/chat/')
  assert.match(header, /sessionid=a/)
  assert.doesNotMatch(header, /expired/)
  assert.doesNotMatch(header, /other=/)
})
