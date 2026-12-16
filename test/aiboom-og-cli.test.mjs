import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, readFile, readdir, stat, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  AiboomApiError,
  AiboomOgClient,
  assertPublicDns,
  normalizeApiBaseUrl,
  sanitizeLogText,
  sanitizeSecret,
  validatePublicHttpsUrl,
} from '../src/client.mjs';
import {
  FileSecurityError,
  assertValidImageBytes,
  detectImageFormat,
  validateOutputPath,
  writeImageAtomically,
} from '../src/files.mjs';
import {
  EVERGREEN_OFFER,
  PRESET_IDS,
  buildOgPrompt,
  listPresets,
} from '../src/presets.mjs';
import { runCli } from '../src/cli.mjs';
import { runGithubAction } from '../src/action.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Minimal valid binary image headers for PNG, JPEG, and WebP
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const VALID_WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

function makeQuoteToken(payload) {
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${b64}.sig_mock_hmac`;
}

function makeCapture() {
  let text = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      text += chunk.toString('utf8');
      cb();
    },
  });
  return { stream, get text() { return text; } };
}

async function startMockServer(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let jsonBody = null;
    if (rawBody) {
      try {
        jsonBody = JSON.parse(rawBody);
      } catch {
        jsonBody = rawBody;
      }
    }
    await handler(req, res, { rawBody, jsonBody });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = () =>
    new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
  return { baseUrl, close };
}

test('presets & evergreen copy: 6 curated presets and zero forbidden pricing copy', async () => {
  assert.deepEqual(PRESET_IDS, [
    'dark-obsidian',
    'light-editorial',
    'neon-saas',
    'gradient-glass',
    'brutalist-mono',
    'cyber-tokyo',
  ]);
  assert.equal(listPresets().length, 6);
  assert.match(EVERGREEN_OFFER, /59 AI models/);
  assert.match(EVERGREEN_OFFER, /\$9\/mo Wholesale Club/);
  assert.match(EVERGREEN_OFFER, /100% auto-refund/);
  assert.match(EVERGREEN_OFFER, /45 free credits/);

  const prompt = buildOgPrompt({
    title: 'Zero-Dep\nOG\tGenerator',
    subtitle: 'Next.js & Astro',
    brand: 'acme.dev',
    preset: 'cyber-tokyo',
    prompt: 'subtle rain reflections',
  });
  assert.match(prompt, /Zero-Dep OG Generator/);
  assert.match(prompt, /Next\.js & Astro/);
  assert.match(prompt, /acme\.dev/);
  assert.match(prompt, /subtle rain reflections/);
  assert.ok(!/[\r\n\t]/.test(prompt));

  const noTextPrompt = buildOgPrompt({
    title: 'Abstract Geometry',
    preset: 'light-editorial',
    noText: true,
  });
  assert.match(noTextPrompt, /zero text, zero letters/i);

  assert.throws(() => buildOgPrompt({ title: 'Hi', preset: 'nonexistent' }), /Unknown preset/);
  assert.throws(() => buildOgPrompt({ preset: 'dark-obsidian' }), /Either --title or --prompt/);

  const filesToCheck = [
    'package.json',
    'README.md',
    'action.yml',
    'bin/aiboom-og.mjs',
    'src/presets.mjs',
    'src/client.mjs',
    'src/files.mjs',
    'src/cli.mjs',
    'src/action.mjs',
  ];
  for (const rel of filesToCheck) {
    const content = await readFile(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(!/api\s*\+\s*20%/i.test(content), `Forbidden API+20% copy found in ${rel}`);
    assert.ok(!/0%\s*markup/i.test(content), `Forbidden 0% markup copy found in ${rel}`);
  }
});

test('magic-byte validation, extension mismatch reporting & safe atomic writes', async () => {
  assert.equal(detectImageFormat(VALID_PNG), 'png');
  assert.equal(detectImageFormat(VALID_JPEG), 'jpeg');
  assert.equal(detectImageFormat(VALID_WEBP), 'webp');
  assert.equal(detectImageFormat(Buffer.from('<html><body>error</body></html>')), null);
  assert.equal(detectImageFormat(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  assert.equal(detectImageFormat(Buffer.alloc(0)), null);

  assert.throws(
    () => assertValidImageBytes(Buffer.from('<html>not an image</html>')),
    (err) => err instanceof FileSecurityError && err.code === 'invalid_image_bytes',
  );

  const workDir = await mkdtemp(path.join(tmpdir(), 'aiboom-og-files-'));
  const outsideDir = await mkdtemp(path.join(tmpdir(), 'aiboom-og-outside-'));
  try {
    await assert.rejects(
      () => validateOutputPath('../escape.png', { cwd: workDir }),
      (err) => err instanceof FileSecurityError && err.code === 'unsafe_output_path',
    );
    await assert.rejects(
      () => validateOutputPath(path.join(outsideDir, 'evil.png'), { cwd: workDir }),
      (err) => err instanceof FileSecurityError && err.code === 'unsafe_output_path',
    );
    await assert.rejects(
      () => validateOutputPath('package.json', { cwd: workDir }),
      (err) => err instanceof FileSecurityError && err.code === 'unsafe_output_path',
    );
    await assert.rejects(
      () => validateOutputPath('public/og.svg', { cwd: workDir }),
      (err) => err instanceof FileSecurityError && err.code === 'unsafe_output_path',
    );
    await assert.rejects(
      () => validateOutputPath('public/og\u0000.png', { cwd: workDir }),
      (err) => err instanceof FileSecurityError && err.code === 'unsafe_output_path',
    );

    const outsideTarget = path.join(outsideDir, 'victim.png');
    await writeFile(outsideTarget, VALID_PNG);
    await symlink(outsideTarget, path.join(workDir, 'link.png'));
    await assert.rejects(
      () => writeImageAtomically('link.png', VALID_PNG, { cwd: workDir }),
      (err) => err instanceof FileSecurityError && err.code === 'unsafe_output_path',
    );

    await symlink(outsideDir, path.join(workDir, 'linked-dir'));
    await assert.rejects(
      () => writeImageAtomically('linked-dir/og.png', VALID_PNG, { cwd: workDir }),
      (err) => err instanceof FileSecurityError && err.code === 'unsafe_output_path',
    );

    const w1 = await writeImageAtomically('public/blog/og.png', VALID_PNG, { cwd: workDir });
    assert.equal(w1.format, 'png');
    assert.equal(w1.extensionMismatch, false);
    assert.equal(w1.bytes, VALID_PNG.length);
    assert.deepEqual(await readFile(w1.outPath), VALID_PNG);

    // Writing WebP bytes into .png flags extensionMismatch while preserving paid asset by default
    const w2 = await writeImageAtomically('public/blog/og.png', VALID_WEBP, { cwd: workDir });
    assert.equal(w2.format, 'webp');
    assert.equal(w2.extensionMismatch, true);
    assert.deepEqual(await readFile(w2.outPath), VALID_WEBP);

    // strictExtension mode rejects extension mismatch
    await assert.rejects(
      () => writeImageAtomically('public/blog/strict.png', VALID_JPEG, { cwd: workDir, strictExtension: true }),
      (err) => err instanceof FileSecurityError && err.code === 'extension_mismatch',
    );

    const entries = await readdir(path.join(workDir, 'public/blog'));
    assert.deepEqual(entries, ['og.png']);

    await assert.rejects(
      () => writeImageAtomically('public/blog/bad.png', Buffer.from('not-image'), { cwd: workDir }),
      (err) => err instanceof FileSecurityError && err.code === 'invalid_image_bytes',
    );
    await assert.rejects(() => stat(path.join(workDir, 'public/blog/bad.png')), { code: 'ENOENT' });
  } finally {
    await rm(workDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test('URL, SSRF, and IP-pinned DNS guards reject untrusted hosts, HTTP downgrade, and private IPs', async () => {
  assert.equal(normalizeApiBaseUrl('https://aiboom.ai'), 'https://aiboom.ai');
  assert.equal(normalizeApiBaseUrl('https://aiboom.ai/api/v1'), 'https://aiboom.ai');

  for (const badBase of [
    'http://aiboom.ai',
    'https://evil.example.com',
    'https://getaireels.com',
    'https://aiboom.ai:8443',
    'https://user:pass@aiboom.ai',
    'https://aiboom.ai/api/v1?x=1',
    'https://aiboom.ai/other',
    'https://127.0.0.1',
  ]) {
    assert.throws(
      () => normalizeApiBaseUrl(badBase),
      (err) => err instanceof AiboomApiError,
      `Expected reject for ${badBase}`,
    );
  }

  for (const badMedia of [
    'http://media.getaireels.com/a.png',
    'file:///etc/passwd',
    'https://localhost/a.png',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://service.internal/a.png',
    'https://127.0.0.1/a.png',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.1/a.png',
    'https://172.16.5.1/a.png',
    'https://192.168.1.5/a.png',
    'https://100.64.0.1/a.png',
    'https://[::1]/a.png',
    'https://[::ffff:127.0.0.1]/a.png',
    'https://[fe80::1]/a.png',
    'https://[fc00::1]/a.png',
    'https://media.getaireels.com:8443/a.png',
    'https://user:pass@media.getaireels.com/a.png',
  ]) {
    assert.throws(
      () => validatePublicHttpsUrl(badMedia),
      (err) => err instanceof AiboomApiError,
      `Expected SSRF guard to reject ${badMedia}`,
    );
  }

  assert.equal(
    validatePublicHttpsUrl('https://media.getaireels.com/og/card.png'),
    'https://media.getaireels.com/og/card.png',
  );

  // DNS SSRF resolution checks
  const v4 = await assertPublicDns('cdn.example.com', {
    dnsLookup: async () => [{ address: '104.21.10.20', family: 4 }],
  });
  assert.deepEqual(v4, [{ address: '104.21.10.20', family: 4 }]);

  const v6 = await assertPublicDns('cdn6.example.com', {
    dnsLookup: async () => [{ address: '2606:4700::6815:a14', family: 6 }],
  });
  assert.deepEqual(v6, [{ address: '2606:4700::6815:a14', family: 6 }]);

  for (const privateIp of ['127.0.0.1', '10.0.0.9', '169.254.169.254', '::1', '::ffff:10.0.0.1', 'fe80::1']) {
    await assert.rejects(
      () =>
        assertPublicDns('rebind.evil.test', {
          dnsLookup: async () => [{ address: privateIp, family: privateIp.includes(':') ? 6 : 4 }],
        }),
      (err) => err instanceof AiboomApiError && err.code === 'blocked_host',
      `Expected DNS SSRF guard to block ${privateIp}`,
    );
  }

  // Verify pinnedMediaGet invokes our custom lookup directly inside node:https.request and blocks private IP
  let lookupCalls = 0;
  const pinnedClient = new AiboomOgClient({
    apiKey: 'mcp_test_dns_pin_001122334455',
    dnsLookup: async () => {
      lookupCalls += 1;
      return [{ address: '10.0.0.42', family: 4 }];
    },
  });
  await assert.rejects(
    () => pinnedClient.downloadImage('https://rebind.example.com/og.png'),
    (err) => err instanceof AiboomApiError && err.code === 'blocked_host',
  );
  assert.equal(lookupCalls, 1, 'Pinned socket lookup must perform exactly one DNS resolution');

  // Verify pre-aborted AbortSignal in pinnedMediaGet cleanly rejects with code='cancelled' (no TDZ error)
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => pinnedClient.downloadImage('https://rebind.example.com/og.png', { signal: aborted.signal }),
    (err) => err instanceof AiboomApiError && err.code === 'cancelled',
  );
});

test('mock-HTTP integration: models, quote token omission, dry-run cap gate, max-credits guard, full generate E2E', async () => {
  const secretToken = 'mcp_super_secret_token_9f8e7d6c5b4a3210';
  const calls = [];
  let pollCount = 0;

  let srvBase = '';
  const srv = await startMockServer(async (req, res, { jsonBody }) => {
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: jsonBody });

    if (req.url === '/cdn/og-card.png') {
      assert.equal(req.headers.authorization, undefined, 'CDN download must never include Bearer token');
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(VALID_PNG);
      return;
    }

    if (req.headers.authorization !== `Bearer ${secretToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'unauthorized', message: `Invalid token ${req.headers.authorization}` } }));
      return;
    }

    if (req.method === 'GET' && req.url === '/api/v1/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'aiboom-api-v1', scopes: ['read', 'generate'] }));
      return;
    }

    if (req.method === 'GET' && req.url.startsWith('/api/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: {
            all: [
              { id: 'nano_banana_3', name: 'Nano Banana 3', kind: 'image', credits: 20, available: true },
              { id: 'flux31', name: 'FLUX 3.1', kind: 'image', credits: 19, available: true },
            ],
            tools: [],
          },
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/api/v1/quotes') {
      const credits = jsonBody.modelId === 'flux31' ? 19 : 20;
      const quotePayload = {
        quoteId: 'q_mock_01',
        modelId: jsonBody.modelId,
        kind: 'image',
        credits,
        aspect: jsonBody.aspect || '16:9',
        refCount: jsonBody.refCount ?? 0,
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ...quotePayload,
          quoteToken: makeQuoteToken(quotePayload),
          expiresInSec: 600,
          confirmRequired: true,
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/api/v1/generations') {
      assert.equal(jsonBody.maxCredits, 30);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'job_og_100', status: 'running', modelId: 'nano_banana_3', creditsSpent: 20 }));
      return;
    }

    if (req.method === 'GET' && req.url === '/api/v1/generations/job_og_100') {
      pollCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (pollCount === 1) {
        res.end(JSON.stringify({ jobId: 'job_og_100', status: 'running' }));
      } else {
        res.end(JSON.stringify({ jobId: 'job_og_100', status: 'done', urls: [`${srvBase}/cdn/og-card.png`] }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'Not found' } }));
  });
  srvBase = srv.baseUrl;

  const workDir = await mkdtemp(path.join(tmpdir(), 'aiboom-og-e2e-'));
  const clientFactory = ({ apiKey }) =>
    new AiboomOgClient({
      apiKey,
      apiBaseUrl: srv.baseUrl,
      allowLoopbackForTest: true,
      sleep: async () => {},
    });

  try {
    // 1. ping
    {
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(['ping', '--json'], {
        env: { AIBOOM_API_KEY: secretToken },
        cwd: workDir,
        stdout: out.stream,
        stderr: err.stream,
        clientFactory,
      });
      assert.equal(code, 0, err.text);
      assert.equal(JSON.parse(out.text).service, 'aiboom-api-v1');
    }

    // 2. models
    {
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(['models', '--category', 'image', '--json'], {
        env: { AIBOOM_API_KEY: secretToken },
        cwd: workDir,
        stdout: out.stream,
        stderr: err.stream,
        clientFactory,
      });
      assert.equal(code, 0, err.text);
      assert.equal(JSON.parse(out.text).models.all.length, 2);
      assert.equal(calls.at(-1).url, '/api/v1/models?category=image');
    }

    // 3. quote --json omits raw quoteToken by default; --include-token opts in
    {
      const out1 = makeCapture();
      const err1 = makeCapture();
      const code1 = await runCli(['quote', '--model', 'flux-3.1', '--aspect', '16:9', '--json'], {
        env: { AIBOOM_API_KEY: secretToken },
        cwd: workDir,
        stdout: out1.stream,
        stderr: err1.stream,
        clientFactory,
      });
      assert.equal(code1, 0, err1.text);
      const parsed1 = JSON.parse(out1.text);
      assert.equal(parsed1.modelId, 'flux31');
      assert.equal(parsed1.credits, 19);
      assert.equal(parsed1.quoteToken, undefined, 'quote --json must omit spend-authorizing quoteToken by default');

      const out2 = makeCapture();
      const code2 = await runCli(['quote', '--model', 'flux-3.1', '--include-token', '--json'], {
        env: { AIBOOM_API_KEY: secretToken },
        cwd: workDir,
        stdout: out2.stream,
        stderr: makeCapture().stream,
        clientFactory,
      });
      assert.equal(code2, 0);
      assert.equal(typeof JSON.parse(out2.text).quoteToken, 'string');
    }

    // 4. generate --dry-run within cap -> exit 0, 0 generations started, 0 files written
    {
      const beforeGenCalls = calls.filter((c) => c.url === '/api/v1/generations').length;
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(
        ['generate', '--title', 'Dry Run Test', '--preset', 'neon-saas', '--out', 'public/dry.png', '--dry-run', '--json'],
        {
          env: { AIBOOM_API_KEY: secretToken },
          cwd: workDir,
          stdout: out.stream,
          stderr: err.stream,
          clientFactory,
        },
      );
      assert.equal(code, 0, err.text);
      const parsed = JSON.parse(out.text);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.credits, 20);
      assert.equal(parsed.withinMaxCredits, true);
      assert.equal(calls.filter((c) => c.url === '/api/v1/generations').length, beforeGenCalls);
      await assert.rejects(() => stat(path.join(workDir, 'public/dry.png')), { code: 'ENOENT' });
    }

    // 5. generate --dry-run OVER cap -> exit 1 (CI budget gate!), 0 generations started
    {
      const beforeGenCalls = calls.filter((c) => c.url === '/api/v1/generations').length;
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(
        ['generate', '--title', 'Dry Run Over Cap', '--out', 'public/dry2.png', '--max-credits', '10', '--dry-run', '--json'],
        {
          env: { AIBOOM_API_KEY: secretToken },
          cwd: workDir,
          stdout: out.stream,
          stderr: err.stream,
          clientFactory,
        },
      );
      assert.equal(code, 1);
      const parsed = JSON.parse(err.text);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.withinMaxCredits, false);
      assert.equal(parsed.error.code, 'exceeds_max_credits');
      assert.equal(calls.filter((c) => c.url === '/api/v1/generations').length, beforeGenCalls);
    }

    // 6. generate --max-credits 10 blocks BEFORE calling /api/v1/generations (0 spend!)
    {
      const beforeGenCalls = calls.filter((c) => c.url === '/api/v1/generations').length;
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(
        ['generate', '--title', 'Budget Cap Test', '--out', 'public/capped.png', '--max-credits', '10', '--json'],
        {
          env: { AIBOOM_API_KEY: secretToken },
          cwd: workDir,
          stdout: out.stream,
          stderr: err.stream,
          clientFactory,
        },
      );
      assert.equal(code, 1);
      const parsedErr = JSON.parse(err.text);
      assert.equal(parsedErr.ok, false);
      assert.equal(parsedErr.error.code, 'exceeds_max_credits');
      assert.equal(calls.filter((c) => c.url === '/api/v1/generations').length, beforeGenCalls);
    }

    // 7. generate full E2E happy path
    {
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(
        [
          'generate',
          '--title',
          'Shipping Edge AI in 2026',
          '--preset',
          'dark-obsidian',
          '--out',
          'public/og.png',
          '--max-credits',
          '30',
          '--poll-interval',
          '1',
          '--json',
        ],
        {
          env: { AIBOOM_API_KEY: secretToken },
          cwd: workDir,
          stdout: out.stream,
          stderr: err.stream,
          clientFactory,
        },
      );
      assert.equal(code, 0, err.text);
      const parsed = JSON.parse(out.text);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.dryRun, false);
      assert.equal(parsed.jobId, 'job_og_100');
      assert.equal(parsed.creditsSpent, 20);
      assert.equal(parsed.format, 'png');
      assert.equal(parsed.extensionMismatch, false);
      assert.equal(parsed.bytes, VALID_PNG.length);
      assert.deepEqual(await readFile(path.join(workDir, 'public/og.png')), VALID_PNG);
      assert.equal(pollCount, 2);
    }
  } finally {
    await srv.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('mock-HTTP error & security scenarios: 409 price_changed, 401 redaction, workflow-cmd sanitization, jobId preservation, fail-closed kind', async () => {
  const secretToken = 'mcp_leaked_test_secret_abcdef0123456789';
  let mode = '409';
  let startCount = 0;

  let srvBase = '';
  const srv = await startMockServer(async (req, res, { jsonBody }) => {
    if (mode === 'api_redirect') {
      res.writeHead(302, { Location: 'https://evil.example.com/steal-token' });
      res.end();
      return;
    }
    if (mode === '401_echo') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'unauthorized',
            message: `Rejected header ${req.headers.authorization}\n::add-mask::injected\n::error::pwned ${secretToken}`,
          },
        }),
      );
      return;
    }

    if (req.url === '/cdn/bad-html.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end('<html><body>Not a PNG</body></html>');
      return;
    }

    if (req.url === '/cdn/redirect-evil') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }

    if (req.method === 'POST' && req.url === '/api/v1/quotes') {
      const payload = {
        quoteId: 'q_err_1',
        modelId: jsonBody.modelId,
        ...(mode === 'missing_kind' ? {} : { kind: mode === 'non_image' ? 'video' : 'image' }),
        credits: 20,
        aspect: '16:9',
        refCount: 0,
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...payload, quoteToken: makeQuoteToken(payload), expiresInSec: 600 }));
      return;
    }

    if (req.method === 'POST' && req.url === '/api/v1/generations') {
      startCount += 1;
      if (mode === '409') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'price_changed', message: 'Model price updated.' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: `job_${mode}`, status: 'running', creditsSpent: 20 }));
      return;
    }

    if (req.method === 'GET' && req.url === '/api/v1/generations/job_failed_refund') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'job_failed_refund', status: 'failed', error: 'Upstream timeout', refunded: true }));
      return;
    }

    if (req.method === 'GET' && req.url === '/api/v1/generations/job_bad_bytes') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'job_bad_bytes', status: 'done', urls: [`${srvBase}/cdn/bad-html.png`] }));
      return;
    }

    if (req.method === 'GET' && req.url === '/api/v1/generations/job_bad_url') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'job_bad_url', status: 'done', urls: ['http://169.254.169.254/metadata'] }));
      return;
    }

    if (req.method === 'GET' && req.url === '/api/v1/generations/job_cdn_ssrf') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'job_cdn_ssrf', status: 'done', urls: [`${srvBase}/cdn/redirect-evil`] }));
      return;
    }

    res.writeHead(404);
    res.end();
  });
  srvBase = srv.baseUrl;

  const workDir = await mkdtemp(path.join(tmpdir(), 'aiboom-og-err-'));
  const clientFactory = ({ apiKey }) =>
    new AiboomOgClient({
      apiKey,
      apiBaseUrl: srv.baseUrl,
      allowLoopbackForTest: true,
      sleep: async () => {},
    });

  try {
    // 1. 409 price_changed -> surfaces cleanly and NEVER auto-retries
    {
      mode = '409';
      startCount = 0;
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(
        ['generate', '--title', 'Price Shift', '--out', 'public/p.png', '--json'],
        { env: { AIBOOM_API_KEY: secretToken }, cwd: workDir, stdout: out.stream, stderr: err.stream, clientFactory },
      );
      assert.equal(code, 1);
      const parsed = JSON.parse(err.text);
      assert.equal(parsed.error.code, 'price_changed');
      assert.equal(parsed.error.statusCode, 409);
      assert.equal(startCount, 1);
    }

    // 2. 401 unauthorized redacts AIBOOM_API_KEY AND collapses newlines (no workflow-command injection)
    {
      mode = '401_echo';
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(['ping'], {
        env: { AIBOOM_API_KEY: secretToken },
        cwd: workDir,
        stdout: out.stream,
        stderr: err.stream,
        clientFactory,
      });
      assert.equal(code, 1);
      assert.ok(!err.text.includes(secretToken));
      assert.ok(!err.text.includes('\n::add-mask::'));
      assert.ok(!err.text.includes('\n::error::'));
      assert.equal(err.text.trim().split('\n').length, 1, 'Human stderr error must be single-line');
    }

    // 3. API 302 redirect is strictly blocked without forwarding token
    {
      mode = 'api_redirect';
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(['models', '--json'], {
        env: { AIBOOM_API_KEY: secretToken },
        cwd: workDir,
        stdout: out.stream,
        stderr: err.stream,
        clientFactory,
      });
      assert.equal(code, 1);
      const parsed = JSON.parse(err.text);
      assert.equal(parsed.error.code, 'redirect_blocked');
      assert.equal(parsed.error.statusCode, 302);
    }

    // 4. Upstream failed job surfaces 100% auto-refund flag + jobId + creditsSpent
    {
      mode = 'failed_refund';
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(
        ['generate', '--title', 'Fail Refund', '--out', 'public/f.png', '--json'],
        { env: { AIBOOM_API_KEY: secretToken }, cwd: workDir, stdout: out.stream, stderr: err.stream, clientFactory },
      );
      assert.equal(code, 1);
      const parsed = JSON.parse(err.text);
      assert.equal(parsed.error.jobId, 'job_failed_refund');
      assert.equal(parsed.error.creditsSpent, 20);
      assert.equal(parsed.error.refunded, true);
      assert.match(parsed.error.message, /100% of credits were automatically refunded/);
    }

    // 5. Post-start download failure (bad magic bytes) preserves jobId + creditsSpent so user can recover
    {
      mode = 'bad_bytes';
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(
        ['generate', '--title', 'Bad Bytes', '--out', 'public/spoof.png', '--json'],
        { env: { AIBOOM_API_KEY: secretToken }, cwd: workDir, stdout: out.stream, stderr: err.stream, clientFactory },
      );
      assert.equal(code, 1);
      const parsed = JSON.parse(err.text);
      assert.equal(parsed.error.code, 'invalid_image_bytes');
      assert.equal(parsed.error.jobId, 'job_bad_bytes');
      assert.equal(parsed.error.creditsSpent, 20);
      await assert.rejects(() => stat(path.join(workDir, 'public/spoof.png')), { code: 'ENOENT' });
    }

    // 6. Post-start invalid media URL in waitForJob preserves jobId + creditsSpent
    {
      mode = 'bad_url';
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(
        ['generate', '--title', 'Bad URL', '--out', 'public/badurl.png', '--json'],
        { env: { AIBOOM_API_KEY: secretToken }, cwd: workDir, stdout: out.stream, stderr: err.stream, clientFactory },
      );
      assert.equal(code, 1);
      const parsed = JSON.parse(err.text);
      assert.equal(parsed.error.jobId, 'job_bad_url');
      assert.equal(parsed.error.creditsSpent, 20);
    }

    // 7. Image CDN redirect to AWS metadata IP 169.254.169.254 blocked by SSRF guard + preserves jobId
    {
      mode = 'cdn_ssrf';
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(
        ['generate', '--title', 'SSRF Redirect', '--out', 'public/ssrf.png', '--json'],
        { env: { AIBOOM_API_KEY: secretToken }, cwd: workDir, stdout: out.stream, stderr: err.stream, clientFactory },
      );
      assert.equal(code, 1);
      const parsed = JSON.parse(err.text);
      assert.ok(['insecure_url', 'blocked_host'].includes(parsed.error.code));
      assert.equal(parsed.error.jobId, 'job_cdn_ssrf');
      await assert.rejects(() => stat(path.join(workDir, 'public/ssrf.png')), { code: 'ENOENT' });
    }

    // 8. Fail-closed non-image guard: BOTH kind='video' AND missing kind rejected BEFORE spending credits
    for (const testMode of ['non_image', 'missing_kind']) {
      mode = testMode;
      const prevStarts = startCount;
      const out = makeCapture();
      const err = makeCapture();
      const code = await runCli(
        ['generate', '--title', 'Video Block', '--model', 'kling5_unlisted', '--out', 'public/v.png', '--json'],
        { env: { AIBOOM_API_KEY: secretToken }, cwd: workDir, stdout: out.stream, stderr: err.stream, clientFactory },
      );
      assert.equal(code, 1);
      assert.equal(JSON.parse(err.text).error.code, 'non_image_model');
      assert.equal(startCount, prevStarts, `Must not spend credits when quote kind is ${testMode}`);
    }
  } finally {
    await srv.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('quote token tampering mismatch and sanitizeSecret / sanitizeLogText edge cases', async () => {
  const tok = 'mcp_99887766554433221100aabbccddeeff';
  const redacted = sanitizeSecret(`Failed Authorization: Bearer ${tok} with mcp_abcdef1234567890`, tok);
  assert.ok(!redacted.includes(tok));
  assert.ok(!redacted.includes('mcp_abcdef1234567890'));
  assert.match(redacted, /\[REDACTED\]/);
  assert.equal(
    sanitizeSecret('Valid Bearer API token required.', tok),
    'Valid Bearer API token required.',
  );
  assert.equal(
    sanitizeSecret('Leak Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig here', tok),
    'Leak Bearer [REDACTED] here',
  );
  assert.equal(
    sanitizeLogText('Line1\n::error::boom\r\nLine2', tok),
    'Line1 ::error::boom Line2',
  );

  // Tampered quote response where outer credits != quoteToken payload credits
  const srv = await startMockServer((_req, res) => {
    const tokenPayload = { quoteId: 'q_tamper', modelId: 'nano_banana_3', kind: 'image', credits: 99, refCount: 0, aspect: '16:9' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ quoteId: 'q_tamper', modelId: 'nano_banana_3', kind: 'image', credits: 20, quoteToken: makeQuoteToken(tokenPayload) }));
  });
  try {
    const client = new AiboomOgClient({
      apiKey: tok,
      apiBaseUrl: srv.baseUrl,
      allowLoopbackForTest: true,
    });
    await assert.rejects(
      () => client.quote({ modelId: 'nano_banana_3', aspect: '16:9' }),
      (err) => err instanceof AiboomApiError && err.code === 'quote_mismatch',
    );
  } finally {
    await srv.close();
  }
});

test('GitHub Action runner (action.yml + src/action.mjs): leading-dash titles, out-path filter, symlink invocation & GITHUB_OUTPUT', async () => {
  // Static security audit of action.yml: NEVER interpolate ${{ inputs.* }} inside run: lines
  const actionYml = await readFile(path.join(REPO_ROOT, 'action.yml'), 'utf8');
  for (const line of actionYml.split('\n')) {
    if (/^\s*run\s*:/.test(line)) {
      assert.ok(!line.includes('${{ inputs.'), `action.yml must never interpolate inputs in run: ${line}`);
    }
  }

  let srvBase = '';
  const srv = await startMockServer((req, res, { jsonBody }) => {
    if (req.url === '/cdn/hero.jpg') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(VALID_JPEG);
      return;
    }
    if (req.url === '/api/v1/quotes') {
      const payload = { quoteId: 'q_gha', modelId: jsonBody.modelId, kind: 'image', credits: 20, aspect: '16:9', refCount: 0 };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...payload, quoteToken: makeQuoteToken(payload) }));
      return;
    }
    if (req.url === '/api/v1/generations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'job_gha_1', status: 'done', creditsSpent: 20 }));
      return;
    }
    if (req.url === '/api/v1/generations/job_gha_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'job_gha_1', status: 'done', urls: [`${srvBase}/cdn/hero.jpg`] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  srvBase = srv.baseUrl;

  const workDir = await mkdtemp(path.join(tmpdir(), 'aiboom-og-gha-'));
  const ghOutFile = path.join(workDir, 'github_output.txt');
  await writeFile(ghOutFile, '', 'utf8');

  try {
    // 1. Leading-dash title + shell metacharacters work safely without parseArgs ambiguity
    const out = makeCapture();
    const err = makeCapture();
    const code = await runGithubAction({
      cwd: workDir,
      stdout: out.stream,
      stderr: err.stream,
      env: {
        AIBOOM_API_KEY: 'mcp_gha_token_1122334455667788',
        GITHUB_OUTPUT: ghOutFile,
        INPUT_TITLE: '-5% faster builds $(echo hacked) `id` "quotes"',
        INPUT_PRESET: 'brutalist-mono',
        INPUT_OUT: 'public/gha-og.jpg',
        INPUT_MAX_CREDITS: '30',
        INPUT_POLL_INTERVAL_SECONDS: '1',
      },
      clientFactory: ({ apiKey }) =>
        new AiboomOgClient({
          apiKey,
          apiBaseUrl: srv.baseUrl,
          allowLoopbackForTest: true,
          sleep: async () => {},
        }),
    });
    assert.equal(code, 0, err.text);
    const ghOutput = await readFile(ghOutFile, 'utf8');
    assert.match(ghOutput, /^job-id=job_gha_1$/m);
    assert.match(ghOutput, /^credits=20$/m);
    assert.match(ghOutput, /^model=nano_banana_3$/m);
    assert.match(ghOutput, /^format=jpeg$/m);
    assert.match(ghOutput, /^dry-run=false$/m);
    assert.deepEqual(await readFile(path.join(workDir, 'public/gha-og.jpg')), VALID_JPEG);

    // 2. Shell metacharacters in INPUT_OUT are rejected in Action mode
    const badOutErr = makeCapture();
    const badOutCode = await runGithubAction({
      cwd: workDir,
      stdout: makeCapture().stream,
      stderr: badOutErr.stream,
      env: {
        AIBOOM_API_KEY: 'mcp_gha_token_1122334455667788',
        INPUT_TITLE: 'Normal Title',
        INPUT_OUT: 'public/x";id;".png',
      },
    });
    assert.equal(badOutCode, 1);
    assert.match(badOutErr.text, /unsafe_output_path/);

    // 3. Symlinked action.mjs invocation executes (never silently exits 0!)
    const symLinkAction = path.join(workDir, 'symlinked-action.mjs');
    await symlink(path.join(REPO_ROOT, 'src/action.mjs'), symLinkAction);
    let symExitCode = 0;
    let symStderr = '';
    try {
      await execFileAsync(process.execPath, [symLinkAction], {
        cwd: workDir,
        env: { PATH: process.env.PATH, INPUT_TITLE: '' },
      });
    } catch (e) {
      symExitCode = e.code;
      symStderr = String(e.stderr || '');
    }
    assert.notEqual(symExitCode, 0, 'Symlinked action.mjs must execute and report missing title instead of no-op');
    assert.match(symStderr, /cli_usage_error/);
  } finally {
    await srv.close();
    await rm(workDir, { recursive: true, force: true });
  }
});
