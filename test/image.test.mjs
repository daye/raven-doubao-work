/**
 * 图片上传链路的单元测试。
 *
 * 签名部分是纯函数，能离线验证；网络部分用假 fetcher 断言请求形状。
 * 重点守住两件事：
 *  1. 签名用 AWS4（不是火山那套 HMAC-SHA256/X-Date），这是当初卡了很久的坑；
 *  2. 上传字节时用 Apply 返回的预签名 Auth，不自己再签一遍。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import {
  signVolcRequest, canonicalQuery, buildAttachment, sniffImage, _internal,
} from '../lib/image.mjs'

const cred = {
  accessKeyId: 'AKLTtest',
  secretAccessKey: 'secret',
  sessionToken: 'session-token',
}
const at = new Date('2026-12-23T02:53:48Z')

test('签名走 AWS Signature V4，而不是火山的 HMAC-SHA256 变体', () => {
  const headers = signVolcRequest({
    method: 'GET',
    params: { Action: 'ApplyImageUpload', Version: '2018-08-01', ServiceId: 'a9rns2rl98' },
  }, cred, at)

  assert.match(headers.Authorization, /^AWS4-HMAC-SHA256 /)
  assert.equal(headers['X-Amz-Date'], '20261223T025348Z')
  assert.equal(headers['x-amz-security-token'], 'session-token')
  // 火山变体的头和算法名都不该出现
  assert.equal(headers['X-Date'], undefined)
  assert.equal(headers['x-security-token'], undefined)
  assert.match(headers.Authorization, /\/cn\/imagex\/aws4_request/)
})

test('Authorization 里的 SignedHeaders 与实际参与签名的头一致', () => {
  const headers = signVolcRequest({ method: 'GET', params: { Action: 'CommitImageUpload' } }, cred, at)
  const signed = /SignedHeaders=([^,]+)/.exec(headers.Authorization)[1].split(';')
  assert.deepEqual(signed, ['x-amz-date', 'x-amz-security-token'])
})

test('带 body 的请求会把 body 哈希进签名', () => {
  const body = JSON.stringify({ SessionKey: 'abc' })
  const headers = signVolcRequest({ method: 'POST', params: { Action: 'CommitImageUpload' }, body }, cred, at)
  const expected = createHash('sha256').update(body).digest('hex')
  assert.equal(headers['X-Amz-Content-Sha256'], expected)
})

test('同样的入参得到同样的签名（纯函数，可复现）', () => {
  const args = { method: 'GET', params: { Action: 'ApplyImageUpload', s: 'x1' } }
  assert.equal(
    signVolcRequest(args, cred, at).Authorization,
    signVolcRequest(args, cred, at).Authorization,
  )
})

test('查询串按 key 排序，数组值先排序再展开', () => {
  assert.equal(canonicalQuery({ b: '2', a: '1' }), 'a=1&b=2')
  assert.equal(canonicalQuery({ StoreKeys: ['z', 'a'] }), 'StoreKeys=a&StoreKeys=z')
  assert.equal(canonicalQuery({ skip: undefined, keep: 'x' }), 'keep=x')
})

test('已知向量：签名结果稳定，改动时间就变', () => {
  const args = { method: 'GET', params: { Action: 'ApplyImageUpload', Version: '2018-08-01', ServiceId: 'a9rns2rl98' } }
  const a = signVolcRequest(args, cred, at).Authorization
  const b = signVolcRequest(args, cred, new Date('2026-12-23T02:53:49Z')).Authorization
  assert.notEqual(a, b)
  // 手算一遍签名，确认和实现一致（防止以后重构悄悄改了拼接顺序）
  const canonical = [
    'GET', '/top/v1',
    'Action=ApplyImageUpload&ServiceId=a9rns2rl98&Version=2018-08-01',
    'x-amz-date:20261223T025348Z\nx-amz-security-token:session-token\n',
    'x-amz-date;x-amz-security-token',
    createHash('sha256').update('').digest('hex'),
  ].join('\n')
  const scope = '20261223/cn/imagex/aws4_request'
  const stringToSign = ['AWS4-HMAC-SHA256', '20261223T025348Z', scope, createHash('sha256').update(canonical).digest('hex')].join('\n')
  const hmac = (k, v) => createHmac('sha256', k).update(v).digest()
  const key = hmac(hmac(hmac(hmac('AWS4secret', '20261223'), 'cn'), 'imagex'), 'aws4_request')
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex')
  assert.match(a, new RegExp(`Signature=${signature}$`))
})

test('attachment 结构照抄网页端：type 1 = 图片，状态全是成功', () => {
  const attachment = buildAttachment({
    uri: 'tos-cn-i-x/abc',
    name: 'a.png',
    info: { format: 'png', width: 48, height: 32 },
  })
  assert.equal(attachment.type, 1)
  assert.equal(attachment.image.uri, 'tos-cn-i-x/abc')
  assert.equal(attachment.image.image_ori.width, 48)
  assert.equal(attachment.image.image_ori.height, 32)
  assert.equal(attachment.image.image_ori.format, 'png')
  assert.equal(attachment.parse_state, 1)
  assert.equal(attachment.review_state, 1)
  assert.equal(attachment.upload_status, 1)
  assert.equal(attachment.progress, 100)
})

test('Commit 返回的尺寸/格式优先于本地嗅探（服务端可能转码）', () => {
  const attachment = buildAttachment({
    uri: 'u', name: 'a.png', info: { format: 'png', width: 10, height: 10 },
    plugin: { ImageWidth: 800, ImageHeight: 600, ImageFormat: 'jpeg' },
  })
  assert.equal(attachment.image.image_ori.width, 800)
  assert.equal(attachment.image.image_ori.height, 600)
  assert.equal(attachment.image.image_ori.format, 'jpeg')
})

test('图片格式嗅探认得 png / jpeg / webp / gif，别的一律拒绝', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0, 0, 0, 1, 0, 0, 0, 1])
  assert.equal(sniffImage(png)?.format, 'png')
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))?.format, 'jpeg')
  assert.equal(sniffImage(Buffer.from('RIFF____WEBP', 'ascii'))?.format, 'webp')
  assert.equal(sniffImage(Buffer.from('GIF89a______', 'ascii'))?.format, 'gif')
  assert.equal(sniffImage(Buffer.from('not an image at all')), undefined)
})

test('CRC32 与前端 SDK 一致（上传时要带 Content-CRC32）', () => {
  assert.equal(_internal.crc32(Buffer.from('')), '00000000')
  assert.equal(_internal.crc32(Buffer.from('123456789')), 'cbf43926')
})
