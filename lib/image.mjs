/**
 * 图片上传。
 *
 * 豆包不接受外链图片，也不接受 base64 直接塞进消息：图片必须先传到它自己的
 * 对象存储（火山 ImageX / TOS），拿到一个资源 key，再把 key 放进
 * `attachment_block` 发出去。这里把整条链走完。
 *
 * 整条链四步（都已实测跑通）：
 *
 *   1. POST /alice/resource/prepare_upload   （普通登录态，不用签名）
 *      → service_id / upload_host / upload_auth_token（STS 临时凭据，约 1 小时）
 *   2. GET  https://www.doubao.com/top/v1?Action=ApplyImageUpload&Version=2018-08-01&ServiceId=...
 *      → UploadAddress.UploadHosts[0] + StoreInfos[0].{StoreUri, Auth}
 *   3. POST https://{UploadHost}/upload/v1/{StoreUri}   （Authorization = StoreInfos[0].Auth）
 *      → {"code":2000,...}
 *   4. POST https://www.doubao.com/top/v1?Action=CommitImageUpload&Version=2018-08-01&ServiceId=...
 *      body: {"SessionKey": "..."}   → 拿到最终 Uri
 *
 * **签名是关键**，之前一直卡在这里。实测结论：
 *  - 用的是 **AWS Signature V4**（`AWS4-HMAC-SHA256` / `X-Amz-Date` /
 *    `x-amz-security-token` / `aws4_request`），**不是**火山那套
 *    `HMAC-SHA256` + `X-Date` + `request`。前端打包了两份 SDK，走的是 AWS4 那份。
 *  - 签名主机是 `https://www.doubao.com/top/v1`（路径 `/top/v1`），不是
 *    `imagex.bytedanceapi.com`。直连 imagex 会被判 InvalidAuthorization。
 *  - region 用 `cn`，service 用 `imagex`。
 *  - `access_key` / `secret_key` 用 prepare_upload 返回的**原始字符串**，
 *    不要再 base64 解码——解出来的二进制不是可用的 AK/SK。
 *  - 第 3 步传字节**不需要自己签名**，用第 2 步返回的 `Auth` 预签名串即可。
 *
 * **注意**：`upload_auth_token` 和 `StoreInfos[].Auth` 都是真实可用的云凭据。
 * 排查时不要打印到日志或贴进 issue。
 */
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { ProviderError } from './errors.mjs'

const IMAGEX_SERVICE = 'a9rns2rl98'
const PREPARE_PATH = '/alice/resource/prepare_upload'
/** 实测的真实参数体 */
const PREPARE_BODY = { tenant_id: '5', scene_id: '5', resource_type: 2 }

/** 签名网关。豆包把 ImageX 的 OpenAPI 代理在这个路径下。 */
const GATEWAY = 'https://www.doubao.com/top/v1'
const GATEWAY_PATH = '/top/v1'
const SIGN_REGION = 'cn'
const SIGN_SERVICE = 'imagex'

/** 20MB 上限：与网页端 uploadMultiEntityConf.maxImageSize 一致 */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/** 图片格式与尺寸嗅探。豆包只认 png / jpeg / webp / gif */
export function sniffImage(buffer) {
  if (buffer.length < 12) return undefined
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    if (buffer.length >= 24) {
      return { format: 'png', mime: 'image/png', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
    }
    return { format: 'png', mime: 'image/png', width: 0, height: 0 }
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let at = 2
    while (at + 9 < buffer.length) {
      if (buffer[at] !== 0xff) { at++; continue }
      const marker = buffer[at + 1]
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        return { format: 'jpeg', mime: 'image/jpeg', height: buffer.readUInt16BE(at + 5), width: buffer.readUInt16BE(at + 7) }
      }
      at += 2 + buffer.readUInt16BE(at + 2)
    }
    return { format: 'jpeg', mime: 'image/jpeg', width: 0, height: 0 }
  }
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { format: 'webp', mime: 'image/webp', width: 0, height: 0 }
  }
  if (buffer.subarray(0, 3).toString('ascii') === 'GIF') {
    return { format: 'gif', mime: 'image/gif', width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
  }
  return undefined
}

/** CRC32（TOS 上传要带，和前端 SDK 算的是同一个值） */
function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    crc ^= buffer[i]
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

// ------------------------------------------------------------------ 签名

const sha256hex = (value) => createHash('sha256').update(value).digest('hex')
const hmac = (key, value) => createHmac('sha256', key).update(value).digest()

/** 这些头不参与签名（前端 SDK 里的固定清单） */
const NON_SIGNABLE = ['authorization', 'content-type', 'content-length', 'user-agent', 'presigned-expires', 'expect', 'x-amzn-trace-id']

/** 前端 n()：encodeURIComponent 之外还转义 + 和 * */
function encodeValue(value) {
  try {
    return encodeURIComponent(value)
      .replace(/[^A-Za-z0-9_.~\-%]+/g, (match) => escape(match))
      .replace(/[*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  } catch {
    return ''
  }
}

/** 规范化查询串：key 排序，数组先排序再展开 */
export function canonicalQuery(params = {}) {
  return Object.keys(params).sort().map((key) => {
    const value = params[key]
    if (value === null || value === undefined) return ''
    const name = encodeValue(key)
    if (!name) return ''
    if (Array.isArray(value)) return `${name}=${value.map(encodeValue).sort().join(`&${name}=`)}`
    return `${name}=${encodeValue(value)}`
  }).filter(Boolean).join('&')
}

/** 实际拼到 URL 上的查询串（保持原始顺序，值做标准编码） */
function toQueryString(params = {}) {
  const out = []
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) for (const item of value) out.push(`${key}=${encodeURIComponent(item)}`)
    else if (value !== null && value !== undefined) out.push(`${key}=${encodeURIComponent(value)}`)
  }
  return out.join('&')
}

const iso8601 = (date) => date.toISOString().replace(/\.\d{3}Z$/, 'Z')

/**
 * 按 AWS Signature V4 给一个 ImageX OpenAPI 请求签名。
 *
 * 纯函数，不碰网络，便于单测：给同样的入参永远得到同样的 Authorization。
 *
 * @param {{method: string, params?: object, headers?: object, body?: string}} request
 * @param {{accessKeyId: string, secretAccessKey: string, sessionToken: string}} credential
 * @param {Date} now 用服务端时间（prepare_upload 返回的 current_time），避免本机时钟偏
 * @returns {object} 补好签名头的 headers
 */
export function signVolcRequest(request, credential, now) {
  const headers = { ...(request.headers || {}) }
  headers['X-Amz-Date'] = iso8601(now).replace(/[:\-]|\.\d{3}/g, '')
  if (credential.sessionToken) headers['x-amz-security-token'] = credential.sessionToken
  if (request.body) headers['X-Amz-Content-Sha256'] = sha256hex(request.body)

  const signable = Object.keys(headers)
    .map((key) => key.toLowerCase())
    .filter((key) => key.startsWith('x-amz-') || !NON_SIGNABLE.includes(key))
    .sort()

  const canonicalHeaders = Object.keys(headers)
    .map((key) => [key, headers[key]])
    .sort((a, b) => (a[0].toLowerCase() < b[0].toLowerCase() ? -1 : 1))
    .filter(([key]) => signable.includes(key.toLowerCase()))
    .map(([key, value]) => `${key.toLowerCase()}:${String(value).replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '')}`)
    .join('\n')

  const bodyHash = headers['X-Amz-Content-Sha256'] || sha256hex(request.body ?? '')
  const canonical = [
    request.method.toUpperCase(),
    GATEWAY_PATH,
    canonicalQuery(request.params),
    `${canonicalHeaders}\n`,
    signable.join(';'),
    bodyHash,
  ].join('\n')

  const datePart = headers['X-Amz-Date'].slice(0, 8)
  const scope = `${datePart}/${SIGN_REGION}/${SIGN_SERVICE}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', headers['X-Amz-Date'], scope, sha256hex(canonical)].join('\n')

  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${credential.secretAccessKey}`, datePart), SIGN_REGION), SIGN_SERVICE),
    'aws4_request',
  )
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')

  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${credential.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signable.join(';')}, Signature=${signature}`
  return headers
}

// ------------------------------------------------------------------ 上传

/** 解析 prepare_upload 的凭据，并校正时钟（用服务端 current_time） */
function credentialFrom(prepared) {
  const token = prepared?.upload_auth_token
  if (!token?.access_key || !token?.secret_key) {
    throw new ProviderError('豆包没有下发图片上传凭据，稍后重试。', 502, 'upload_credential_missing')
  }
  const serverTime = token.current_time ? new Date(String(token.current_time).replace(' ', 'T')) : undefined
  return {
    credential: {
      accessKeyId: String(token.access_key),
      secretAccessKey: String(token.secret_key),
      sessionToken: String(token.session_token ?? ''),
    },
    serviceId: String(prepared.service_id || IMAGEX_SERVICE),
    now: serverTime && !Number.isNaN(serverTime.getTime()) ? serverTime : new Date(),
  }
}

/** 拿一份上传凭据（按账号缓存到过期前 5 分钟） */
async function uploadTicket(session, signal) {
  const cached = session.imageTicket
  if (cached && cached.expiresAt > Date.now()) return cached
  const prepared = await session.json(PREPARE_PATH, PREPARE_BODY, signal)
  const { credential, serviceId, now } = credentialFrom(prepared)
  const expiresAt = credential.sessionToken
    ? Date.now() + 50 * 60_000
    : Date.now() + 5 * 60_000
  const ticket = { credential, serviceId, now, expiresAt }
  session.imageTicket = ticket
  return ticket
}

/** 带签名的 ImageX OpenAPI 调用（GET 用于 Apply，POST 用于 Commit） */
async function imagexCall(session, ticket, { method, params, body }, signal) {
  const headers = signVolcRequest({ method, params, body, headers: body ? { 'Content-Type': 'application/json' } : {} }, ticket.credential, ticket.now)
  const url = `${GATEWAY}?${toQueryString(params)}`
  const response = await session.fetcher(url, {
    method,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
    headers: {
      ...headers,
      Cookie: session.jar.headerFor('https://www.doubao.com/'),
      Origin: 'https://www.doubao.com',
      Referer: 'https://www.doubao.com/chat/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
    },
    ...(body ? { body } : {}),
  })
  const text = await response.text()
  let payload
  try { payload = JSON.parse(text) }
  catch { throw new ProviderError(`图片上传网关返回的不是 JSON（HTTP ${response.status}）。`, 502, 'upload_bad_gateway') }
  const error = payload?.ResponseMetadata?.Error
  if (!response.ok || error) {
    // 凭据过期就丢掉缓存，下次重新申请
    if (error?.Code === 'InvalidAuthorization' || response.status === 403) session.imageTicket = undefined
    throw new ProviderError(
      `图片上传被豆包拒绝：${error?.Code || response.status}${error?.Message ? `（${error.Message}）` : ''}`,
      502, 'upload_rejected',
    )
  }
  return payload
}

/**
 * 上传一张图片，返回可直接放进 `attachment_block.attachments` 的对象。
 *
 * @param {import('./session.mjs').DesktopSession} session
 * @param {{data: Buffer, name?: string}} image
 * @param {AbortSignal} [signal]
 */
export async function uploadImage(session, image, signal) {
  const data = image?.data ?? Buffer.alloc(0)
  const info = sniffImage(data)
  if (!info) {
    throw new ProviderError('不认识的图片格式，只支持 png / jpeg / webp / gif。', 400, 'unsupported_image')
  }
  if (data.length > MAX_IMAGE_BYTES) {
    throw new ProviderError('图片超过 20MB。', 400, 'image_too_large')
  }

  const ticket = await uploadTicket(session, signal)

  // 1) Apply：拿到上传地址 + 预签名 Auth
  const apply = await imagexCall(session, ticket, {
    method: 'GET',
    params: {
      Action: 'ApplyImageUpload',
      Version: '2018-08-01',
      ServiceId: ticket.serviceId,
      NeedFallback: 'true',
      s: Math.random().toString(36).slice(2),
    },
  }, signal)

  const address = apply?.Result?.UploadAddress
  const store = address?.StoreInfos?.[0]
  const host = address?.UploadHosts?.[0]
  if (!store?.StoreUri || !store?.Auth || !host) {
    throw new ProviderError('豆包没有返回图片上传地址，稍后重试。', 502, 'upload_no_address')
  }

  // 2) 传字节：不需要自己签名，用上一步的预签名 Auth
  const uploadResponse = await session.fetcher(`https://${host}/upload/v1/${store.StoreUri}`, {
    method: 'POST',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000),
    headers: {
      Authorization: store.Auth,
      'Content-CRC32': crc32(data),
      'Content-Type': 'application/octet-stream',
      'X-Storage-U': '0',
    },
    body: data,
  })
  const uploadText = await uploadResponse.text()
  let uploadResult
  try { uploadResult = JSON.parse(uploadText) } catch { uploadResult = undefined }
  // TOS 用 2000 表示成功；其它码都算失败
  if (!uploadResponse.ok || (uploadResult?.code !== undefined && uploadResult.code !== 2000)) {
    throw new ProviderError(
      `图片上传失败：${uploadResult?.message || `HTTP ${uploadResponse.status}`}`,
      502, 'upload_failed',
    )
  }

  // 3) Commit：让服务端确认这次上传，图片才真正可用
  const commit = await imagexCall(session, ticket, {
    method: 'POST',
    params: { Action: 'CommitImageUpload', Version: '2018-08-01', ServiceId: ticket.serviceId, NeedFallback: 'true' },
    body: JSON.stringify({ SessionKey: address.SessionKey }),
  }, signal)

  const committed = commit?.Result?.Results?.[0]
  const uri = committed?.Uri || store.StoreUri
  const plugin = commit?.Result?.PluginResult?.[0]
  if (committed?.UriStatus !== undefined && committed.UriStatus !== 2000) {
    throw new ProviderError(`图片提交失败（${committed.UriStatus}）。`, 502, 'upload_commit_failed')
  }

  return buildAttachment({ uri, name: image.name || `image.${info.format}`, info, plugin })
}

/**
 * 组装成豆包消息里的 attachment 项。
 *
 * 字段名和枚举值都照抄网页端（见 lib/protocol.mjs 的 attachment_block）：
 * type 1 = 图片，parse_state 1 = 成功，review_state 1 = 通过，upload_status 1 = 成功。
 */
export function buildAttachment({ uri, name, info, plugin }) {
  const width = Number(plugin?.ImageWidth) || info?.width || 0
  const height = Number(plugin?.ImageHeight) || info?.height || 0
  const format = plugin?.ImageFormat || info?.format || ''
  return {
    type: 1,
    identifier: '',
    image: {
      name,
      uri,
      image_ori: { url: '', width, height, format, url_formats: {} },
    },
    parse_state: 1,
    review_state: 1,
    upload_status: 1,
    progress: 100,
  }
}

export const _internal = {
  crc32, IMAGEX_SERVICE, PREPARE_PATH, PREPARE_BODY, GATEWAY, GATEWAY_PATH,
  SIGN_REGION, SIGN_SERVICE, toQueryString, encodeValue, credentialFrom, MAX_IMAGE_BYTES,
}
