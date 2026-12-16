// Express + app.listen 风格
// 演示：异步路由包装（asyncHandler）+ 全局错误处理中间件 + 静态文件托管
// 平台自动拦截 listen 端口；本地用 process.env.PORT || 3000
const express = require('express');
const path = require('path');
const OSS = require('ali-oss');
const MNSClient = require('@alicloud/mns');
const Credential = require('@alicloud/credentials').default;
const app = express();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// async 路由包装器：把 Promise rejection 转给错误中间件
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.get('/api/health', (req, res) => {
  res.json({ ok: true, framework: 'express', flavor: 'listen', service: '留言板修改替换文件测试删除代码修改的88888', message: '服务运行中' });
});

app.get('/api/users/:id', asyncHandler(async (req, res) => {
  // 模拟异步查库
  const profile = await Promise.resolve({ name: `访客#${req.params.id}`, avatar: `/avatars/${req.params.id}.png` });
  res.json({ user: req.params.id, source: 'express', ...profile });
}));

app.post('/api/echo', asyncHandler(async (req, res) => {
  res.json({ received: req.body, echoed: true, timestamp: new Date().toISOString() });
}));

// 演示全局错误处理：抛出异常会被下方错误中间件捕获
app.get('/api/error-demo', asyncHandler(async () => {
  throw new Error('演示错误：Express 全局错误中间件已捕获');
}));

// 公网出口探针：返回函数出向公网 IP；失败说明运行时无公网出口，用于区分平台出向与目标侧问题
app.get('/api/egress', asyncHandler(async (req, res) => {
  try {
    const r = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(8000) });
    res.json({ ok: true, egressIp: (await r.text()).trim() });
  } catch (err) {
    res.status(502).json({ ok: false, message: err.message, cause: err.cause ? (err.cause.code || err.cause.message) : null });
  }
}));

// ---------------------------------------------------------------------------
// 集成实例发现：按注入变量的 <EnvPrefix>_<后缀> 动态建注册表
// EnvPrefix 由用例通过 AddRoutineFunctionIntegrateCloudProduct 指定，
// 因此同一份代码可适配任意实例组合，无需为每个实例硬编码
// ---------------------------------------------------------------------------
function discoverInstances(suffixes) {
  const registry = {};
  for (const key of Object.keys(process.env)) {
    for (const suffix of suffixes) {
      if (!key.endsWith(`_${suffix}`)) continue;
      const prefix = key.slice(0, key.length - suffix.length - 1);
      if (!registry[prefix]) registry[prefix] = { prefix, vars: {} };
      registry[prefix].vars[suffix] = process.env[key];
    }
  }
  return registry;
}

// 凭证来源判别：credentials_uri=平台注入；static_sts_env=静态 STS 变量；其余走默认凭证链
function cloudCredentialSource() {
  if (process.env.ALIBABA_CLOUD_CREDENTIALS_URI) return 'credentials_uri';
  if (process.env.ALIBABA_CLOUD_ACCESS_KEY_ID && process.env.ALIBABA_CLOUD_SECURITY_TOKEN) return 'static_sts_env';
  return 'default_chain';
}
// 延迟构造：凭证链缺失时只影响集成路由，不让进程启动即崩
let cloudCred = null;
function cloudCredential() {
  if (!cloudCred) {
    cloudCred = process.env.ALIBABA_CLOUD_CREDENTIALS_URI
      ? new Credential({ type: 'credentials_uri', credentialsURI: process.env.ALIBABA_CLOUD_CREDENTIALS_URI })
      : new Credential();
  }
  return cloudCred;
}

const pickNet = (req) => (req.query.net === 'public' ? 'public' : 'internal');

// ---------------------------------------------------------------------------
// OSS 读写路由（ali-oss SDK + @alicloud/credentials 凭证链）
// ?inst=<EnvPrefix> 选实例，?net=public 切公网（默认内网）
// X-Oss-* 头留证；写/删仅限 probe/ 前缀防误伤桶内对象
// ---------------------------------------------------------------------------
const OSS_SUFFIXES = [
  'OSS_ASSETS_BUCKET',
  'OSS_ASSETS_ENDPOINT_INTERNAL',
  'OSS_ASSETS_ENDPOINT_PUBLIC',
  'OSS_ASSETS_REGION',
];
const OSS_INSTANCES = discoverInstances(OSS_SUFFIXES);
for (const conf of Object.values(OSS_INSTANCES)) {
  conf.bucket = conf.vars.OSS_ASSETS_BUCKET;
  conf.region = conf.vars.OSS_ASSETS_REGION;
  conf.endpoints = {
    internal: conf.vars.OSS_ASSETS_ENDPOINT_INTERNAL,
    public: conf.vars.OSS_ASSETS_ENDPOINT_PUBLIC,
  };
}

function pickOss(req) {
  const inst = req.query.inst || Object.keys(OSS_INSTANCES)[0] || '';
  const net = pickNet(req);
  const conf = OSS_INSTANCES[inst];
  if (!conf) return { inst, net, unknown: true };
  return { inst, net, conf };
}

const ossClients = {};
async function ossClient(inst, net) {
  const cacheKey = `${inst}:${net}`;
  if (ossClients[cacheKey]) return ossClients[cacheKey];
  const conf = OSS_INSTANCES[inst];
  const endpoint = conf.endpoints[net];
  if (!conf.bucket || !endpoint) return null;
  const c = await cloudCredential().getCredential();
  // 注入 region 为 cn-beijing 式，SDK 需要 oss- 前缀
  const region = conf.region && !conf.region.startsWith('oss-') ? `oss-${conf.region}` : conf.region;
  ossClients[cacheKey] = new OSS({
    region,
    bucket: conf.bucket,
    endpoint,
    accessKeyId: c.accessKeyId,
    accessKeySecret: c.accessKeySecret,
    stsToken: c.securityToken,
    secure: true,
    // 短超时：不可达链路快速失败，避免挂到边缘 524
    timeout: 15 * 1000,
    refreshSTSToken: async () => {
      const n = await cloudCredential().getCredential();
      return { accessKeyId: n.accessKeyId, accessKeySecret: n.accessKeySecret, stsToken: n.securityToken };
    },
    refreshSTSTokenInterval: 15 * 60 * 1000,
  });
  return ossClients[cacheKey];
}

function ossReady(res, client, conf, net) {
  if (!client) {
    res.status(503).json({
      error: 'oss_not_configured',
      message: `缺少环境变量：${conf.prefix}_${net === 'public' ? 'OSS_ASSETS_ENDPOINT_PUBLIC' : 'OSS_ASSETS_ENDPOINT_INTERNAL'} / ${conf.prefix}_OSS_ASSETS_BUCKET`,
    });
    return false;
  }
  return true;
}

function ossErrorStatus(err) {
  switch (err.code) {
    case 'NoSuchKey': case 'NoSuchBucket': return 404;
    case 'AccessDenied': case 'InvalidAccessKeyId': case 'SecurityTokenExpired': case 'InvalidSecurityToken': return 403;
    default: break;
  }
  const sc = Number(err.status || err.statusCode);
  if (sc >= 400 && sc < 600) return sc;
  if (err instanceof TypeError || err.name === 'TypeError' || /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN/.test(err.code || err.message)) return 502;
  return 500;
}
const ossHandler = (fn) => asyncHandler(async (req, res) => {
  // 每个响应都带实际实例与链路信息，便于测试留证
  const { inst, net, conf, unknown } = pickOss(req);
  res.set('X-Oss-Inst', inst);
  res.set('X-Oss-Net', net);
  res.set('X-Oss-Bucket', (conf && conf.bucket) || '(missing)');
  res.set('X-Oss-Endpoint', (conf && conf.endpoints[net]) || '(missing)');
  if (unknown) {
    res.status(400).json({ error: 'unknown_instance', message: `inst 不在注册表：${inst}，可选 ${Object.keys(OSS_INSTANCES).join('/') || '(无注入)'}` });
    return;
  }
  try {
    await fn(req, res);
  } catch (err) {
    // cause 里才有真实网络原因码（ENOTFOUND/ETIMEDOUT/ECONNREFUSED）
    const cause = err.cause ? ` (cause: ${err.cause.code || err.cause.message})` : '';
    console.error('[oss-error]', inst, net, err.code || err.status, err.message + cause);
    res.status(ossErrorStatus(err)).json({ error: 'oss_error', inst, net, code: err.code || err.status, message: err.message + cause });
  }
});
// 写/删只允许 probe/ 前缀（测试命名空间），读/列举不限
const ossWriteKeyCheck = (key, res) => {
  if (!key || !key.startsWith('probe/')) {
    res.status(403).json({ error: 'key_not_allowed', message: '写/删仅限 probe/ 前缀对象' });
    return false;
  }
  return true;
};

// 集成配置回显（不含密钥）：核对注入变量与凭证通道是否就绪
app.get('/api/oss/instances', (req, res) => {
  res.json({
    default: Object.keys(OSS_INSTANCES)[0] || null,
    credentialSource: cloudCredentialSource(),
    credentialsUriPresent: Boolean(process.env.ALIBABA_CLOUD_CREDENTIALS_URI),
    instances: Object.values(OSS_INSTANCES).map((c) => ({
      inst: c.prefix, region: c.region, bucket: c.bucket, endpoints: c.endpoints,
    })),
  });
});

// 连通性检查：getBucketInfo 真实调用，验证链路 + 凭证
app.get('/api/oss/health', ossHandler(async (req, res) => {
  const { inst, net, conf } = pickOss(req);
  const client = await ossClient(inst, net);
  if (!ossReady(res, client, conf, net)) return;
  const info = await client.getBucketInfo();
  res.json({
    ok: true, inst, net, bucket: conf.bucket, endpoint: conf.endpoints[net],
    credentialSource: cloudCredentialSource(), location: info.bucket.Location, storageClass: info.bucket.StorageClass,
  });
}));

// 读：列举对象（prefix/limit）
app.get('/api/oss/objects', ossHandler(async (req, res) => {
  const { inst, net, conf } = pickOss(req);
  const client = await ossClient(inst, net);
  if (!ossReady(res, client, conf, net)) return;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const r = await client.list({ prefix: req.query.prefix || '', 'max-keys': limit }, {});
  const objects = (r.objects || []).map((o) => ({ name: o.name, size: o.size, lastModified: o.lastModified }));
  res.json({ inst, net, prefix: req.query.prefix || '', count: objects.length, isTruncated: r.isTruncated, objects });
}));

// 读：按 key 取对象内容（文本）
app.get('/api/oss/object', ossHandler(async (req, res) => {
  const { inst, net, conf } = pickOss(req);
  const client = await ossClient(inst, net);
  if (!ossReady(res, client, conf, net)) return;
  const key = req.query.key;
  if (!key) {
    res.status(400).json({ error: 'missing_key', message: 'query 参数 key 必填' });
    return;
  }
  const r = await client.get(key);
  res.json({ inst, net, key, content: r.content.toString('utf8') });
}));

// 写：上传对象（probe/ 前缀）
app.post('/api/oss/object', ossHandler(async (req, res) => {
  const { inst, net, conf } = pickOss(req);
  const client = await ossClient(inst, net);
  if (!ossReady(res, client, conf, net)) return;
  const { key, content } = req.body || {};
  if (!key || typeof content !== 'string') {
    res.status(400).json({ error: 'empty_body', message: '请求体需含 key 与字符串 content' });
    return;
  }
  if (!ossWriteKeyCheck(key, res)) return;
  // 桶默认归档类时默认类对象直读报 InvalidObjectState，探针对象显式 Standard
  const r = await client.put(key, Buffer.from(content, 'utf8'), { headers: { 'x-oss-storage-class': 'Standard' } });
  res.status(201).json({ inst, net, key, name: r.name, url: r.url });
}));

// 写：按 key 删除（probe/ 前缀；OSS 删不存在对象也 204，删后判存在用 GET 404）
app.delete('/api/oss/object', ossHandler(async (req, res) => {
  const { inst, net, conf } = pickOss(req);
  const client = await ossClient(inst, net);
  if (!ossReady(res, client, conf, net)) return;
  const key = req.query.key;
  if (!ossWriteKeyCheck(key, res)) return;
  await client.delete(key);
  res.json({ inst, net, deleted: key });
}));

// ---------------------------------------------------------------------------
// MNS 主题模式路由（@alicloud/mns SDK，与 OSS 共用运行时凭证链）
// ?inst=<EnvPrefix> 选实例，?net=public 切公网（默认内网）
// 平台未注入 ACCOUNT_ID，UID 从 endpoint 首段解析；X-Mns-* 头留证
// ---------------------------------------------------------------------------
const MNS_SUFFIXES = [
  'MNS_ASSETS_ENDPOINT_INTERNAL',
  'MNS_ASSETS_ENDPOINT_PUBLIC',
  'MNS_REGION',
  'MNS_TOPIC_NAME',
];
const MNS_INSTANCES = discoverInstances(MNS_SUFFIXES);
for (const conf of Object.values(MNS_INSTANCES)) {
  conf.region = conf.vars.MNS_REGION;
  conf.topic = conf.vars.MNS_TOPIC_NAME;
  conf.endpoints = {
    internal: conf.vars.MNS_ASSETS_ENDPOINT_INTERNAL,
    public: conf.vars.MNS_ASSETS_ENDPOINT_PUBLIC,
  };
  const host = conf.endpoints.internal || conf.endpoints.public || '';
  const m = /^(\d+)\.mns\./.exec(host);
  conf.accountId = m ? m[1] : undefined;
}

function pickMns(req) {
  const inst = req.query.inst || Object.keys(MNS_INSTANCES)[0] || '';
  const net = pickNet(req);
  const conf = MNS_INSTANCES[inst];
  if (!conf) return { inst, net, unknown: true };
  return { inst, net, conf };
}

const mnsClients = {};
async function mnsClient(inst, net) {
  const cacheKey = `${inst}:${net}`;
  if (mnsClients[cacheKey]) return mnsClients[cacheKey];
  const conf = MNS_INSTANCES[inst];
  const host = conf.endpoints[net];
  if (!conf.accountId || !host) return null;
  const c = await cloudCredential().getCredential();
  // SDK 要求自定义 endpoint 必须带 scheme，注入变量为裸域名，补 https
  const endpoint = /^https?:\/\//.test(host) ? host : `https://${host}`;
  mnsClients[cacheKey] = new MNSClient(conf.accountId, {
    region: conf.region,
    endpoint,
    accessKeyId: c.accessKeyId,
    accessKeySecret: c.accessKeySecret,
    securityToken: c.securityToken,
    refreshSTSToken: async () => {
      const n = await cloudCredential().getCredential();
      return { accessKeyId: n.accessKeyId, accessKeySecret: n.accessKeySecret, stsToken: n.securityToken };
    },
    refreshSTSTokenInterval: 15 * 60 * 1000,
    // 短超时：不可达链路快速失败，避免挂到边缘 524
    connectTimeout: 8 * 1000,
    readTimeout: 15 * 1000,
  });
  return mnsClients[cacheKey];
}

function mnsReady(res, client, conf, net) {
  if (!client) {
    res.status(503).json({
      error: 'mns_not_configured',
      message: `缺少环境变量：${conf.prefix}_${net === 'public' ? 'MNS_ASSETS_ENDPOINT_PUBLIC' : 'MNS_ASSETS_ENDPOINT_INTERNAL'}（或无法从 endpoint 解析 ACCOUNT_ID）`,
    });
    return false;
  }
  return true;
}

// SDK 错误形态：name='MNS<Code>Error'、message 含 "failed with <status>"，无 code/status 字段
function mnsErrorInfo(err) {
  const m = /^MNS(.+)Error$/.exec(err.name || '');
  const sm = /failed with (\d{3})/.exec(err.message || '');
  return { code: m ? m[1] : err.code, status: sm ? Number(sm[1]) : undefined };
}
function mnsErrorStatus(err) {
  const { code, status } = mnsErrorInfo(err);
  if (code === 'AccessDenied' || code === 'InvalidAccessKeyId' || code === 'SecurityTokenExpired' || code === 'InvalidSecurityToken') return 403;
  if (code === 'TopicNotExist' || code === 'SubscriptionNotExist') return 404;
  if (status >= 400 && status < 600) return status;
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|timeout/i.test(err.code || err.message)) return 502;
  return 500;
}
const mnsHandler = (fn) => asyncHandler(async (req, res) => {
  const { inst, net, conf, unknown } = pickMns(req);
  res.set('X-Mns-Inst', inst);
  res.set('X-Mns-Net', net);
  res.set('X-Mns-Endpoint', (conf && conf.endpoints[net]) || '(missing)');
  res.set('X-Mns-Topic', (conf && conf.topic) || '(missing)');
  if (unknown) {
    res.status(400).json({ error: 'unknown_instance', message: `inst 不在注册表：${inst}，可选 ${Object.keys(MNS_INSTANCES).join('/') || '(无注入)'}` });
    return;
  }
  try {
    await fn(req, res);
  } catch (err) {
    const { code } = mnsErrorInfo(err);
    const cause = err.cause ? ` (cause: ${err.cause.code || err.cause.message})` : '';
    console.error('[mns-error]', inst, net, code, err.message + cause);
    res.status(mnsErrorStatus(err)).json({ error: 'mns_error', inst, net, code, message: err.message + cause });
  }
});

// 集成配置回显（不含密钥）：accountId 为 endpoint 解析出的 UID
app.get('/api/mns/instances', (req, res) => {
  res.json({
    default: Object.keys(MNS_INSTANCES)[0] || null,
    credentialSource: cloudCredentialSource(),
    instances: Object.values(MNS_INSTANCES).map((c) => ({
      inst: c.prefix, region: c.region, accountId: c.accountId, topic: c.topic, endpoints: c.endpoints,
    })),
  });
});

// 连通性：listTopic 真实调用（接入链路 + 凭证）
app.get('/api/mns/topics', mnsHandler(async (req, res) => {
  const { inst, net, conf } = pickMns(req);
  const client = await mnsClient(inst, net);
  if (!mnsReady(res, client, conf, net)) return;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const r = await client.listTopic(undefined, limit, req.query.prefix || '');
  const topics = Array.isArray(r.body) ? r.body : (r.body ? [r.body] : []);
  res.json({ inst, net, count: topics.length, topics });
}));

// 主题属性：连通性备选判据 + 主题元数据（默认用注入的测试主题）
app.get('/api/mns/topic', mnsHandler(async (req, res) => {
  const { inst, net, conf } = pickMns(req);
  const client = await mnsClient(inst, net);
  if (!mnsReady(res, client, conf, net)) return;
  const name = req.query.name || conf.topic;
  if (!name) {
    res.status(400).json({ error: 'missing_topic', message: '需 query 参数 name 或注入 TOPIC_NAME' });
    return;
  }
  const r = await client.getTopicAttributes(name);
  res.json({ inst, net, topic: name, attributes: r.body });
}));

// 发布消息（主题模式）：仅允许注入的测试主题或 probe- 前缀主题
app.post('/api/mns/publish', mnsHandler(async (req, res) => {
  const { inst, net, conf } = pickMns(req);
  const client = await mnsClient(inst, net);
  if (!mnsReady(res, client, conf, net)) return;
  const { topic, message } = req.body || {};
  const target = topic || conf.topic;
  if (!target || typeof message !== 'string') {
    res.status(400).json({ error: 'empty_body', message: '请求体需含字符串 message；topic 缺省用注入的测试主题' });
    return;
  }
  if (target !== conf.topic && !target.startsWith('probe-')) {
    res.status(403).json({ error: 'topic_not_allowed', message: '发布仅限注入的测试主题或 probe- 前缀主题' });
    return;
  }
  const r = await client.publishMessage(target, { MessageBody: message });
  res.status(201).json({ inst, net, topic: target, messageId: r.body && r.body.MessageId });
}));

// 路由回归留证：未命中具体路由的请求统一回显执行路径，X-Route-By 区分 region 响应
app.all('/api/*', (req, res) => {
  res.set('X-Route-By', 'region').json({ runtime: 'region', path: req.path, method: req.method });
});
app.all('/efc/*', (req, res) => {
  res.set('X-Route-By', 'region').json({ runtime: 'region', path: req.path, method: req.method });
});

// 全局错误处理中间件（四参数，Express 识别为错误处理器）
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'invalid_json', message: '请求体必须是合法的 JSON 对象或数组' });
    return;
  }
  if (err.type === 'entity.too.large') {
    res.status(413).json({ error: 'body_too_large', message: '请求体超过大小限制' });
    return;
  }
  console.error('[error-handler]', err.message);
  res.status(500).json({ error: 'internal', message: err.message });
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`listening on port ${port}`);
});
