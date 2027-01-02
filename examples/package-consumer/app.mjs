import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import http2 from 'node:http2';
import net from 'node:net';
import { defineEndpoint, endGO, reply } from 'endgo';
import { serveNode } from 'endgo/adapters/node';
import { denoUpgradeHandler } from 'endgo/adapters/ws-deno';
import { defineConnectionEndpoint, serveTcp, serveUdp } from 'endgo/connections';
import { RegExRouter } from 'endgo/routers';
import { createCommerce } from 'endgo/commerce';
import { buildPaddleCheckoutConfig } from 'endgo/commerce/paddle';
import { createEandEService } from 'endgo/EandE';
import { createCloudManager, createDemoProvider, checkDeploymentCompatibility } from 'endgo/cloud-management';
import { lambdaHandler } from 'endgo/adapters/lambda';
import { createAiGateway, createDemoAiProvider } from 'endgo/agentic-ai';

assert.equal(typeof denoUpgradeHandler, 'function');

const app = new endGO({ Router: new RegExRouter() });

app.mid('*', async (_context, next) => {
  const response = await next();
  const headers = new Headers(response.headers);
  headers.set('x-demo', 'package-consumer');
  return new Response(response.body, { status: response.status, headers });
});

app.end('/health', ({ server }) => server.reply(200, { status: 'ok' }));
app.end('/echo', {
  POST: async ({ request, server }) => {
    const value = await request.resolved.body?.json();
    return server.reply(200, { echo: value });
  },
});
app.register(
  defineEndpoint({
    id: 'transport',
    path: '/transport',
    signature: 'ACTOR_EVT_SRV',
    eventHandler: (_actor, event) => reply({ transport: event.transport }),
  }),
);

function frame(payload) {
  const bytes = new TextEncoder().encode(payload);
  const out = new Uint8Array(bytes.length + 4);
  new DataView(out.buffer).setUint32(0, bytes.length, false);
  out.set(bytes, 4);
  return out;
}

const server = serveNode(app, { port: 0, hostname: '127.0.0.1' });
const serverListening = once(server, 'listening');
const h2Server = serveNode(app, { port: 0, hostname: '127.0.0.1', http2: true });
const h2Listening = once(h2Server, 'listening');
let tcpHandle;
let udpHandle;
try {
  await serverListening;
  await h2Listening;
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('x-demo'), 'package-consumer');
  assert.deepEqual(await health.json(), { status: 'ok' });

  const echo = await fetch(`${base}/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'hello' }),
  });
  assert.equal(echo.status, 200);
  assert.deepEqual(await echo.json(), { echo: { message: 'hello' } });

  // HTTP/2 (h2c compat shell): event transport is labeled http2.
  const h2Address = h2Server.address();
  assert.ok(h2Address && typeof h2Address !== 'string');
  const session = http2.connect(`http://127.0.0.1:${h2Address.port}`);
  try {
    const req = session.request({ ':path': '/transport', ':method': 'GET' });
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
    });
    const headers = await new Promise((resolve) => req.on('response', resolve));
    await once(req, 'end');
    assert.equal(headers[':status'], 200);
    assert.deepEqual(JSON.parse(data), { transport: 'http2' });
  } finally {
    session.close();
  }

  // TCP shell: length-prefixed framed echo over a real loopback socket.
  tcpHandle = await serveTcp(
    defineConnectionEndpoint({
      id: 'echo',
      transport: 'tcp',
      eventHandler: (_actor, event) =>
        event.kind === 'msg.received' ? reply(event.payload) : undefined,
    }),
    { port: 0, hostname: '127.0.0.1' },
  );
  const tcpClient = net.createConnection(tcpHandle.port, '127.0.0.1');
  try {
    await once(tcpClient, 'connect');
    const received = once(tcpClient, 'data');
    tcpClient.write(frame('tcp-hello'));
    const [chunk] = await received;
    assert.deepEqual(chunk, Buffer.from(frame('tcp-hello')));
  } finally {
    tcpClient.end();
  }

  // UDP shell: one datagram in, one datagram back to the sender.
  udpHandle = await serveUdp(
    defineConnectionEndpoint({
      id: 'echo-udp',
      transport: 'udp',
      eventHandler: (_actor, event) => reply(event.payload),
    }),
    { port: 0, hostname: '127.0.0.1' },
  );
  let udpVerified = false;
  const udpClient = dgram.createSocket('udp4');
  try {
    const outcome = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('UDP echo timed out')),
        5000,
      );
      udpClient.once('message', (message, sender) => {
        clearTimeout(timer);
        resolve({ message, sender });
      });
      udpClient.send('udp-hello', udpHandle.port, '127.0.0.1', (error) => {
        if (error) {
          clearTimeout(timer);
          resolve({ error });
        }
      });
    });
    if (outcome.error?.code === 'EPERM') {
      // Some sandboxes block the UDP send syscall outright. That is an
      // environment limit, not a shell result: skip with the reason
      // stated, never silently pass.
      console.log('UDP loopback skipped: sandbox blocks UDP send (EPERM)');
    } else if (outcome.error) {
      throw outcome.error;
    } else {
      assert.equal(outcome.message.toString(), 'udp-hello');
      assert.equal(outcome.sender.port, udpHandle.port);
      udpVerified = true;
    }
  } finally {
    udpClient.close();
  }

  // Digital commerce + EandE subpaths resolve (exact case) and run.
  const commerce = createCommerce({
    catalog: [{
      sku: 'app.pro', kind: 'digital', provider: 'paddle', providerPriceId: 'pri_pro',
      grants: ['app.pro'], priceMinor: 2000, currency: 'USD', agentPurchasable: true,
    }],
  });
  const eande = createEandEService({ commerce });
  assert.equal((await eande.ingestUsage('vid_1', [{ name: 'page.view', at: 1 }])).accepted, 0);
  assert.equal(
    buildPaddleCheckoutConfig({ items: [{ priceId: 'pri_pro', quantity: 1 }], uid: 'u1' })
      .customData.uid,
    'u1',
  );
  assert.throws(
    () => createCommerce({
      catalog: [{
        sku: 'shirt', kind: 'physical', provider: 'paddle', providerPriceId: 'pri_x',
        grants: [], priceMinor: 100, currency: 'USD',
      }],
    }),
    /physical/,
  );

  // Cloud Management subpath resolves and the demo ceremony runs.
  const cloudManager = createCloudManager({
    providers: [createDemoProvider()],
    policy: { confirmBeforeDeploy: false },
  });
  const cloudStatus = await cloudManager.status('demo');
  assert.equal(cloudStatus.demo, true);
  await cloudManager.practice('demo', 'demo-api', 'demo-ver-2');
  const promoted = await cloudManager.promote('demo', 'demo-api', 'demo-ver-2');
  assert.equal(promoted.deployment.versions[0].versionId, 'demo-ver-2');

  // Lambda adapter subpath resolves and serves a synthetic event;
  // deployment-target check fails closed for websocket on Lambda.
  const lambdaResult = await lambdaHandler(app)({
    version: '2.0',
    rawPath: '/health',
    rawQueryString: '',
    headers: { host: 'example.lambda-url.us-east-1.on.aws' },
    requestContext: {
      domainName: 'example.lambda-url.us-east-1.on.aws',
      http: { method: 'GET' },
    },
    isBase64Encoded: false,
  });
  assert.equal(lambdaResult.statusCode, 200);
  assert.deepEqual(JSON.parse(lambdaResult.body), { status: 'ok' });
  const compat = checkDeploymentCompatibility(
    { service: 'chat', endpoints: [{ endpoint: '/chat', require: ['websocket'] }] },
    'aws-lambda-function-url',
  );
  assert.equal(compat.ok, false);
  assert.match(compat.failures[0].guidance, /cloudflare-workers/);

  // Agentic AI subpath resolves and the demo gateway answers.
  const aiGateway = createAiGateway({
    providers: [createDemoAiProvider()],
    routes: [{ alias: 'default', primary: { provider: 'demo', model: 'demo-echo' } }],
  });
  const aiResult = await aiGateway.chat({
    model: 'default',
    messages: [{ role: 'user', content: 'package smoke' }],
  });
  assert.equal(aiResult.demo, true);
  assert.match(aiResult.message.content, /\[demo\] echo: package smoke/);
  assert.equal(await aiGateway.verifyLedger(), true);

  console.log(
    'Installed tarball: Node HTTP/1.1 + HTTP/2 servers, middleware, router, ' +
      `JSON body, TCP shell${udpVerified ? ' and UDP shell' : ''} passed`,
  );
} finally {
  await tcpHandle?.close();
  await udpHandle?.close();
  for (const s of [server, h2Server]) {
    if (s.listening) {
      await new Promise((resolve, reject) =>
        s.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }
}
