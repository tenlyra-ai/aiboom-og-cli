// Safe GitHub Action runner for action.yml.
// Reads all inputs purely from INPUT_* environment variables (zero shell interpolation)
// and writes sanitized outputs to GITHUB_OUTPUT using random delimiters.
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { runCli } from './cli.mjs';

const SAFE_ACTION_OUT_RE = /^[A-Za-z0-9._/@-]+$/;

function parseBoolInput(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  return val === 'true' || val === '1' || val === 'yes';
}

function formatGithubOutputLine(name, value) {
  const str = String(value ?? '');
  if (!/[\r\n]/.test(str)) {
    return `${name}=${str}\n`;
  }
  const delim = `aiboom_og_${randomBytes(12).toString('hex')}`;
  return `${name}<<${delim}\n${str}\n${delim}\n`;
}

function resolveRealOrAbs(p) {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export async function runGithubAction({
  env = process.env,
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  clientFactory,
} = {}) {
  const args = ['generate', '--json'];

  const title = (env.INPUT_TITLE ?? '').trim();
  const subtitle = (env.INPUT_SUBTITLE ?? '').trim();
  const brand = (env.INPUT_BRAND ?? '').trim();
  const preset = (env.INPUT_PRESET ?? '').trim();
  const model = (env.INPUT_MODEL ?? '').trim();
  const aspect = (env.INPUT_ASPECT ?? '').trim();
  const out = (env.INPUT_OUT ?? '').trim();
  const maxCredits = (env.INPUT_MAX_CREDITS ?? '').trim();
  const prompt = (env.INPUT_PROMPT ?? '').trim();
  const timeout = (env.INPUT_TIMEOUT_SECONDS ?? '').trim();
  const pollInterval = (env.INPUT_POLL_INTERVAL_SECONDS ?? '').trim();
  const dryRun = parseBoolInput(env.INPUT_DRY_RUN);
  const noText = parseBoolInput(env.INPUT_NO_TEXT);

  // Restrict Action output path characters so downstream workflow steps never receive shell metacharacters.
  if (out && !SAFE_ACTION_OUT_RE.test(out)) {
    stderr.write(
      `Security error [unsafe_output_path]: Action input 'out' may only contain letters, digits, '.', '_', '/', '@', and '-'.\n`,
    );
    return 1;
  }

  // Always pass '--flag=value' so inputs beginning with '-' (e.g. "-5% faster") are never parsed as flags.
  if (title) args.push(`--title=${title}`);
  if (subtitle) args.push(`--subtitle=${subtitle}`);
  if (brand) args.push(`--brand=${brand}`);
  if (preset) args.push(`--preset=${preset}`);
  if (model) args.push(`--model=${model}`);
  if (aspect) args.push(`--aspect=${aspect}`);
  if (out) args.push(`--out=${out}`);
  if (maxCredits) args.push(`--max-credits=${maxCredits}`);
  if (prompt) args.push(`--prompt=${prompt}`);
  if (timeout) args.push(`--timeout=${timeout}`);
  if (pollInterval) args.push(`--poll-interval=${pollInterval}`);
  if (dryRun) args.push('--dry-run');
  if (noText) args.push('--no-text');

  const mergedEnv = {
    ...env,
    AIBOOM_API_KEY: (env.INPUT_API_KEY ?? '').trim() || env.AIBOOM_API_KEY || '',
  };

  let capturedOut = '';
  const captureStream = new Writable({
    write(chunk, _enc, cb) {
      capturedOut += chunk.toString('utf8');
      cb();
    },
  });

  const exitCode = await runCli(args, {
    env: mergedEnv,
    cwd,
    stdout: captureStream,
    stderr,
    clientFactory,
  });

  if (exitCode !== 0) {
    return exitCode;
  }

  let parsed;
  try {
    parsed = JSON.parse(capturedOut);
  } catch {
    stderr.write('Error [action_parse_error]: Failed to parse JSON output from aiboom-og.\n');
    return 1;
  }

  const outLines = [
    formatGithubOutputLine('out-path', parsed.outPath ?? ''),
    formatGithubOutputLine('job-id', parsed.jobId ?? ''),
    formatGithubOutputLine('credits', parsed.creditsSpent ?? parsed.credits ?? ''),
    formatGithubOutputLine('model', parsed.modelId ?? ''),
    formatGithubOutputLine('format', parsed.format ?? ''),
    formatGithubOutputLine('dry-run', parsed.dryRun ? 'true' : 'false'),
  ].join('');

  if (env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, outLines, 'utf8');
  }

  if (parsed.dryRun) {
    stdout.write(
      `aiboom-og dry run complete (0 credits spent): ${parsed.credits} credits quoted for ${parsed.modelId} -> ${parsed.outPath}\n`,
    );
  } else {
    stdout.write(
      `aiboom-og generated ${String(parsed.format || '').toUpperCase()} (${parsed.bytes} bytes, ${parsed.creditsSpent} credits, job ${parsed.jobId}) -> ${parsed.outPath}\n`,
    );
  }
  return 0;
}

const isMain =
  Boolean(process.argv[1]) &&
  resolveRealOrAbs(process.argv[1]) === resolveRealOrAbs(fileURLToPath(import.meta.url));

if (isMain) {
  const code = await runGithubAction();
  process.exitCode = code;
}
