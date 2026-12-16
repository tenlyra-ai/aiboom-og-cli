// CLI command router for aiboom-og (npx aiboom-og).
import { parseArgs } from 'node:util';
import {
  AIBOOM_SITE_URL,
  AiboomApiError,
  AiboomOgClient,
  DEFAULT_API_BASE_URL,
  KNOWN_NON_IMAGE_MODELS,
  canonicalizeModelId,
  sanitizeLogText,
} from './client.mjs';
import { FileSecurityError, validateOutputPath, writeImageAtomically } from './files.mjs';
import {
  ALLOWED_OG_ASPECTS,
  DEFAULT_ASPECT,
  DEFAULT_MAX_CREDITS,
  DEFAULT_MODEL,
  DEFAULT_PRESET,
  EVERGREEN_OFFER,
  PRESET_IDS,
  buildOgPrompt,
  listPresets,
} from './presets.mjs';

export const CLI_VERSION = '1.0.0';

const ALLOWED_CATEGORIES = new Set(['all', 'image', 'photo', 'video', 'audio', 'music', 'tools', 'tool']);

class CliUsageError extends Error {
  constructor(message, code = 'cli_usage_error') {
    super(message);
    this.name = 'CliUsageError';
    this.code = code;
  }
}

export function formatHelpText() {
  return `aiboom-og v${CLI_VERSION} — Generate studio 2K OpenGraph (1200x630) & blog hero images in 1 command.

${EVERGREEN_OFFER}

Usage:
  aiboom-og <command> [options]

Commands:
  generate   Quote, generate, verify magic bytes, and atomically write an OG/hero image
  quote      Fetch exact server credit cost via POST /api/v1/quotes (0 credits spent)
  models     List live AI models via GET /api/v1/models (0 credits spent)
  ping       Verify your AIBOOM_API_KEY via GET /api/v1/ping (0 credits spent)
  presets    List curated web-dev aesthetic presets offline (0 API calls)

Generate options:
  --title <text>           Headline / topic for the OpenGraph card (required unless --prompt)
  --subtitle <text>        Optional secondary subheadline
  --brand <text>           Optional site/brand label (e.g. "acme.dev")
  --preset <id>            Visual preset (${PRESET_IDS.join(' | ')}) [default: ${DEFAULT_PRESET}]
  --model <id>             Image model ID [default: ${DEFAULT_MODEL}]
  --aspect <ratio>         Aspect ratio (${ALLOWED_OG_ASPECTS.join(' | ')}) [default: ${DEFAULT_ASPECT}]
  --prompt <text>          Optional extra custom art direction
  --no-text                Generate pure background artwork with zero embedded text
  --out <path>             Output image path (.png, .jpg, .jpeg, .webp) [default: public/og.png]
  --max-credits <int>      Hard credit ceiling enforced client + server side [default: ${DEFAULT_MAX_CREDITS}]
  --dry-run                Quote only via POST /api/v1/quotes without spending credits
  --timeout <sec>          Max wait time in seconds [default: 180]
  --poll-interval <sec>    Poll interval in seconds [default: 3]
  --allow-outside-cwd      Allow writing --out outside the current working directory
  --json                   Output machine-readable JSON

Quote options:
  --model <id>             Model ID to quote [default: ${DEFAULT_MODEL}]
  --aspect <ratio>         Aspect ratio [default: ${DEFAULT_ASPECT}]
  --ref-count <int>        Reference image count [default: 0]
  --include-token          Include raw single-use quoteToken in --json output
  --json                   Output machine-readable JSON

Models options:
  --category <cat>         Optional filter (all | image | video | audio | tools)
  --json                   Output machine-readable JSON

Environment:
  AIBOOM_API_KEY           Personal mcp_ Bearer token from ${AIBOOM_SITE_URL} (Account -> MCP / API)

Examples:
  AIBOOM_API_KEY=mcp_... npx aiboom-og generate --title "Shipping Edge AI in 2026" --preset dark-obsidian --out public/og.png --dry-run
  AIBOOM_API_KEY=mcp_... npx aiboom-og generate --title "Zero-Config Astro Blog" --preset light-editorial --out public/og.png --max-credits 30
  AIBOOM_API_KEY=mcp_... npx aiboom-og models --category image
`;
}

function parseNonNegativeInt(raw, flagName, { min = 0, max = 1_000_000 } = {}) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new CliUsageError(`Flag ${flagName} must be a whole non-negative integer (got '${raw}').`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new CliUsageError(`Flag ${flagName} must be between ${min} and ${max} (got ${n}).`);
  }
  return n;
}

function parseCommandArgs(args, options) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: true });
  } catch (err) {
    throw new CliUsageError(err instanceof Error ? err.message : String(err));
  }
}

function createClient({ env, clientFactory }) {
  const apiKey = env?.AIBOOM_API_KEY ?? '';
  const apiBaseUrl = env?.AIBOOM_API_BASE_URL || DEFAULT_API_BASE_URL;
  if (typeof clientFactory === 'function') {
    return clientFactory({ apiKey, apiBaseUrl });
  }
  return new AiboomOgClient({ apiKey, apiBaseUrl });
}

function writeJson(stream, obj) {
  stream.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function formatModelsTable(payload) {
  const all = Array.isArray(payload?.models?.all) ? payload.models.all : [];
  const tools = Array.isArray(payload?.models?.tools) ? payload.models.tools : [];
  const lines = [];
  if (all.length === 0 && tools.length === 0) {
    lines.push('No models returned by API.');
    return lines.join('\n');
  }
  lines.push(`Models (${all.length} models${tools.length ? `, ${tools.length} tools` : ''}):`);
  for (const m of all) {
    const id = String(m?.id ?? '').padEnd(20);
    const kind = String(m?.kind ?? '').padEnd(6);
    const credits =
      m?.credits !== undefined
        ? `${m.credits} cr`
        : m?.creditsPer5s !== undefined
          ? `${m.creditsPer5s} cr/5s`
          : '-';
    const name = m?.name ? ` — ${m.name}` : '';
    const avail = m?.available === false ? ' [unavailable]' : '';
    lines.push(`  ${id} ${kind} ${credits.padEnd(10)}${name}${avail}`);
  }
  for (const t of tools) {
    const id = String(t?.id ?? '').padEnd(20);
    const credits = t?.credits !== undefined ? `${t.credits} cr` : '-';
    const name = t?.name ? ` — ${t.name}` : '';
    lines.push(`  ${id} tool   ${credits.padEnd(10)}${name}`);
  }
  lines.push('');
  lines.push(EVERGREEN_OFFER);
  return lines.join('\n');
}

export async function runCli(
  argv,
  {
    env = process.env,
    cwd = process.cwd(),
    stdout = process.stdout,
    stderr = process.stderr,
    clientFactory,
    signal,
  } = {},
) {
  const rawArgs = Array.isArray(argv) ? argv : [];
  const jsonFlagPresent = rawArgs.includes('--json');
  const rawToken = env?.AIBOOM_API_KEY;

  try {
    if (rawArgs.length === 0 || rawArgs[0] === '--help' || rawArgs[0] === '-h' || rawArgs[0] === 'help') {
      stdout.write(formatHelpText());
      return 0;
    }
    if (rawArgs[0] === '--version' || rawArgs[0] === '-v' || rawArgs[0] === 'version') {
      stdout.write(`${CLI_VERSION}\n`);
      return 0;
    }

    const command = rawArgs[0];
    const rest = rawArgs.slice(1);

    if (rest.includes('--help') || rest.includes('-h')) {
      stdout.write(formatHelpText());
      return 0;
    }

    if (command === 'presets') {
      const { values, positionals } = parseCommandArgs(rest, {
        json: { type: 'boolean', default: false },
      });
      if (positionals.length > 0) {
        throw new CliUsageError(`Unexpected positional argument: '${positionals[0]}'.`);
      }
      const presets = listPresets();
      if (values.json) {
        writeJson(stdout, { ok: true, presets });
      } else {
        stdout.write('Built-in OpenGraph presets:\n');
        for (const p of presets) {
          stdout.write(`  ${p.id.padEnd(16)} ${p.description}\n`);
        }
        stdout.write(`\n${EVERGREEN_OFFER}\n`);
      }
      return 0;
    }

    if (command === 'ping') {
      const { values, positionals } = parseCommandArgs(rest, {
        json: { type: 'boolean', default: false },
      });
      if (positionals.length > 0) {
        throw new CliUsageError(`Unexpected positional argument: '${positionals[0]}'.`);
      }
      const client = createClient({ env, clientFactory });
      const res = await client.ping({ signal });
      if (values.json) {
        writeJson(stdout, res);
      } else {
        const scopes = Array.isArray(res.scopes) ? res.scopes.join(', ') : 'unknown';
        stdout.write(`Connected to ${res.service || 'aiboom-api-v1'} (scopes: ${scopes}).\n`);
      }
      return 0;
    }

    if (command === 'models') {
      const { values, positionals } = parseCommandArgs(rest, {
        category: { type: 'string' },
        json: { type: 'boolean', default: false },
      });
      if (positionals.length > 0) {
        throw new CliUsageError(`Unexpected positional argument: '${positionals[0]}'.`);
      }
      if (values.category !== undefined) {
        const cat = values.category.trim().toLowerCase();
        if (!ALLOWED_CATEGORIES.has(cat)) {
          throw new CliUsageError(
            `Invalid --category '${values.category}'. Allowed: all, image, video, audio, tools.`,
          );
        }
      }
      const client = createClient({ env, clientFactory });
      const res = await client.listModels({ category: values.category, signal });
      if (values.json) {
        writeJson(stdout, res);
      } else {
        stdout.write(`${formatModelsTable(res)}\n`);
      }
      return 0;
    }

    if (command === 'quote') {
      const { values, positionals } = parseCommandArgs(rest, {
        model: { type: 'string', default: DEFAULT_MODEL },
        aspect: { type: 'string', default: DEFAULT_ASPECT },
        'ref-count': { type: 'string', default: '0' },
        'include-token': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      });
      if (positionals.length > 0) {
        throw new CliUsageError(`Unexpected positional argument: '${positionals[0]}'.`);
      }
      const refCount = parseNonNegativeInt(values['ref-count'], '--ref-count', { min: 0, max: 10 });
      const aspect = values.aspect.trim();
      if (!ALLOWED_OG_ASPECTS.includes(aspect)) {
        throw new CliUsageError(
          `Unsupported --aspect '${aspect}'. Allowed: ${ALLOWED_OG_ASPECTS.join(', ')}.`,
        );
      }
      const client = createClient({ env, clientFactory });
      const res = await client.quote({
        modelId: values.model,
        aspect,
        refCount,
        signal,
      });
      if (values.json) {
        writeJson(stdout, {
          ok: true,
          modelId: res.modelId,
          kind: res.kind || null,
          credits: res.credits,
          aspect: res.aspect ?? aspect,
          quoteId: res.quoteId ?? null,
          expiresInSec: res.expiresInSec ?? null,
          ...(values['include-token'] ? { quoteToken: res.quoteToken } : {}),
        });
      } else {
        stdout.write(
          `Quote: ${res.credits} credits for model '${res.modelId}' (aspect ${res.aspect ?? aspect}, quoteId ${res.quoteId || 'n/a'}, valid ${res.expiresInSec ?? 600}s). 0 credits spent.\n`,
        );
      }
      return 0;
    }

    if (command === 'generate') {
      const { values, positionals } = parseCommandArgs(rest, {
        title: { type: 'string', default: '' },
        subtitle: { type: 'string', default: '' },
        brand: { type: 'string', default: '' },
        preset: { type: 'string', default: DEFAULT_PRESET },
        model: { type: 'string', default: DEFAULT_MODEL },
        aspect: { type: 'string', default: DEFAULT_ASPECT },
        prompt: { type: 'string', default: '' },
        'no-text': { type: 'boolean', default: false },
        out: { type: 'string', default: 'public/og.png' },
        'max-credits': { type: 'string', default: String(DEFAULT_MAX_CREDITS) },
        'dry-run': { type: 'boolean', default: false },
        timeout: { type: 'string', default: '180' },
        'poll-interval': { type: 'string', default: '3' },
        'allow-outside-cwd': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      });
      if (positionals.length > 0) {
        throw new CliUsageError(`Unexpected positional argument: '${positionals[0]}'.`);
      }

      const aspect = values.aspect.trim();
      if (!ALLOWED_OG_ASPECTS.includes(aspect)) {
        throw new CliUsageError(
          `Unsupported --aspect '${aspect}'. Allowed: ${ALLOWED_OG_ASPECTS.join(', ')}.`,
        );
      }

      const canonicalModel = canonicalizeModelId(values.model);
      if (!canonicalModel) {
        throw new CliUsageError('--model must not be empty.');
      }
      if (KNOWN_NON_IMAGE_MODELS.has(canonicalModel)) {
        throw new CliUsageError(
          `Model '${canonicalModel}' is not a text-to-image model. Use an image model such as '${DEFAULT_MODEL}', 'flux31', or 'ideogram_v3'.`,
        );
      }

      const maxCredits = parseNonNegativeInt(values['max-credits'], '--max-credits', {
        min: 0,
        max: 100_000,
      });
      const timeoutSec = parseNonNegativeInt(values.timeout, '--timeout', { min: 5, max: 900 });
      const pollIntervalSec = parseNonNegativeInt(values['poll-interval'], '--poll-interval', {
        min: 1,
        max: 60,
      });

      let composedPrompt;
      try {
        composedPrompt = buildOgPrompt({
          title: values.title,
          subtitle: values.subtitle,
          brand: values.brand,
          preset: values.preset,
          prompt: values.prompt,
          noText: values['no-text'],
          aspect,
        });
      } catch (err) {
        throw new CliUsageError(err instanceof Error ? err.message : String(err));
      }

      // Validate output path BEFORE making any API calls or spending credits!
      const validatedOutPath = await validateOutputPath(values.out, {
        cwd,
        allowOutsideCwd: values['allow-outside-cwd'],
      });

      const client = createClient({ env, clientFactory });
      const quote = await client.quote({
        modelId: canonicalModel,
        aspect,
        refCount: 0,
        signal,
      });

      // Fail-closed image model guard: require explicit server kind === 'image' before any spend.
      if (quote.kind !== 'image') {
        throw new AiboomApiError(
          `Refusing to run non-image or unverified model '${quote.modelId}' (kind '${quote.kind || 'missing'}') in aiboom-og. No credits were spent.`,
          { code: 'non_image_model' },
        );
      }

      const withinMaxCredits = quote.credits <= maxCredits;

      if (values['dry-run']) {
        const dryResult = {
          ok: withinMaxCredits,
          dryRun: true,
          modelId: quote.modelId,
          preset: values.preset.trim().toLowerCase(),
          aspect: quote.aspect ?? aspect,
          credits: quote.credits,
          maxCredits,
          withinMaxCredits,
          quoteId: quote.quoteId ?? null,
          outPath: validatedOutPath,
          prompt: composedPrompt,
          ...(!withinMaxCredits
            ? {
                error: {
                  code: 'exceeds_max_credits',
                  message: `Quoted cost (${quote.credits} credits) exceeds --max-credits cap (${maxCredits}). 0 credits spent.`,
                },
              }
            : {}),
        };
        if (values.json) {
          writeJson(withinMaxCredits ? stdout : stderr, dryResult);
        } else {
          const targetStream = withinMaxCredits ? stdout : stderr;
          targetStream.write(
            `Dry run (0 credits spent): model '${dryResult.modelId}' quoted ${dryResult.credits} credits (cap: ${maxCredits}${withinMaxCredits ? ', OK' : ', EXCEEDS CAP'}).\n`,
          );
          targetStream.write(
            `  Preset: ${dryResult.preset} | Aspect: ${dryResult.aspect} | Out: ${dryResult.outPath}\n`,
          );
          targetStream.write(`  Prompt: ${dryResult.prompt}\n`);
        }
        return withinMaxCredits ? 0 : 1;
      }

      if (!withinMaxCredits) {
        throw new AiboomApiError(
          `Quoted cost (${quote.credits} credits) exceeds --max-credits cap (${maxCredits}). No credits were spent.`,
          { code: 'exceeds_max_credits' },
        );
      }

      const started = await client.startGeneration({
        quoteToken: quote.quoteToken,
        prompt: composedPrompt,
        maxCredits,
        expectedModelId: canonicalModel,
        signal,
      });

      const jobId = started.jobId;
      const creditsSpent = started.creditsSpent ?? quote.credits;

      let written;
      try {
        const completed = await client.waitForJob(jobId, {
          pollIntervalMs: pollIntervalSec * 1000,
          timeoutMs: timeoutSec * 1000,
          signal,
        });

        const downloaded = await client.downloadImage(completed.primaryUrl, {
          signal,
          timeoutMs: Math.min(timeoutSec * 1000, 60_000),
        });

        written = await writeImageAtomically(values.out, downloaded.buffer, {
          cwd,
          allowOutsideCwd: values['allow-outside-cwd'],
        });
      } catch (postStartErr) {
        throw client.attachJobContext(postStartErr, { jobId, creditsSpent });
      }

      const result = {
        ok: true,
        dryRun: false,
        jobId,
        modelId: quote.modelId,
        preset: values.preset.trim().toLowerCase(),
        aspect: quote.aspect ?? aspect,
        creditsSpent,
        format: written.format,
        extensionMismatch: written.extensionMismatch,
        bytes: written.bytes,
        outPath: written.outPath,
      };

      if (values.json) {
        writeJson(stdout, result);
      } else {
        stdout.write(
          `Generated ${written.format.toUpperCase()} OpenGraph image (${written.bytes} bytes) -> ${written.outPath}\n`,
        );
        stdout.write(
          `  Model: ${result.modelId} | Preset: ${result.preset} | Credits: ${result.creditsSpent} | Job: ${result.jobId}\n`,
        );
        if (written.extensionMismatch) {
          stderr.write(
            `Warning: generated image bytes are ${written.format.toUpperCase()}, which differs from output file extension '${values.out}'.\n`,
          );
        }
      }
      return 0;
    }

    throw new CliUsageError(`Unknown command '${command}'. Run 'aiboom-og --help' for usage.`);
  } catch (err) {
    const isUsage = err instanceof CliUsageError;
    const isApi = err instanceof AiboomApiError;
    const isFile = err instanceof FileSecurityError;
    const rawCode = err?.code || (isUsage ? 'cli_usage_error' : 'error');
    const safeCode = sanitizeLogText(rawCode, rawToken) || 'error';
    const safeMessage = sanitizeLogText(
      err instanceof Error ? err.message : String(err),
      rawToken,
    );

    if (jsonFlagPresent) {
      const payload = {
        ok: false,
        error: {
          code: safeCode,
          message: safeMessage,
          ...(isApi && err.statusCode !== undefined ? { statusCode: err.statusCode } : {}),
          ...(isApi && err.jobId ? { jobId: sanitizeLogText(err.jobId, rawToken) } : {}),
          ...(isApi && err.creditsSpent !== undefined ? { creditsSpent: err.creditsSpent } : {}),
          ...(isApi && err.refunded !== undefined ? { refunded: err.refunded } : {}),
          ...(isApi && err.refundPending !== undefined ? { refundPending: err.refundPending } : {}),
          ...(isApi && err.retryAfterSec !== undefined ? { retryAfterSec: err.retryAfterSec } : {}),
        },
      };
      writeJson(stderr, payload);
    } else {
      const prefix = isFile ? 'Security error' : isUsage ? 'Usage error' : 'Error';
      const jobSuffix =
        isApi && err.jobId
          ? ` (jobId: ${sanitizeLogText(err.jobId, rawToken)}${err.creditsSpent !== undefined ? `, creditsSpent: ${err.creditsSpent}` : ''})`
          : '';
      stderr.write(`${prefix} [${safeCode}]: ${safeMessage}${jobSuffix}\n`);
    }
    return isUsage ? 2 : 1;
  }
}
