// Curated web-developer aesthetic presets for OpenGraph (1200x630) & blog hero covers.

export const EVERGREEN_OFFER =
  'Powered by aiboom.ai — 59 AI models, $9/mo Wholesale Club (60–80% cheaper than Higgsfield & Runway), eternal USD wallet, 100% auto-refund, 45 free credits.';

export const DEFAULT_PRESET = 'dark-obsidian';
export const DEFAULT_MODEL = 'nano_banana_3';
export const DEFAULT_ASPECT = '16:9';
export const DEFAULT_MAX_CREDITS = 30;

export const ALLOWED_OG_ASPECTS = Object.freeze(['16:9', '1:1', '4:5', '3:4', '9:16']);

export const OG_PRESETS = Object.freeze({
  'dark-obsidian': Object.freeze({
    id: 'dark-obsidian',
    name: 'Dark Obsidian',
    description: 'Deep matte #09090B canvas, crisp architectural grid, silver-white rim light, Vercel/Linear SaaS feel.',
    palette: 'matte obsidian black (#09090B), titanium graphite, crisp pure white typography, subtle cool silver rim glow',
    artDirection:
      'Ultra-clean dark developer SaaS OpenGraph social card on a deep matte obsidian background with a faint precision architectural dot grid, subtle specular edge lighting, abstract machined geometric glass accent on the right, generous safe margins, studio 2K clarity.',
    typography:
      'Bold modern geometric sans-serif headline in pure crisp white left-aligned with clean hierarchy and high contrast.',
  }),
  'light-editorial': Object.freeze({
    id: 'light-editorial',
    name: 'Light Editorial',
    description: 'Pure gallery white #FFFFFF & Swiss editorial minimalism, soft daylight shadows, Apple/Stripe blog look.',
    palette: 'pure gallery white (#FFFFFF), warm alabaster, deep ink charcoal (#111111), refined cobalt hairline accent',
    artDirection:
      'Crisp light-mode Swiss editorial OpenGraph hero cover on pure gallery white paper with subtle architectural hairline rules, soft natural studio daylight shadow depth, minimal sculptural editorial accent, airy whitespace and safe padding.',
    typography:
      'Sharp editorial grotesk headline in deep charcoal ink with balanced tracking, generous margins, and effortless readability.',
  }),
  'neon-saas': Object.freeze({
    id: 'neon-saas',
    name: 'Neon SaaS',
    description: 'Deep midnight indigo with electric cyan & violet ambient bloom, modern AI startup launch card.',
    palette: 'midnight indigo (#070B1A), electric cyan (#00E5FF), luminous violet (#7C3AED), crisp white highlights',
    artDirection:
      'High-impact modern AI developer launch OpenGraph banner on a deep midnight indigo canvas with luminous electric cyan and violet radial light bloom, sleek subtle translucent UI wave lines, crisp studio 2K polish, clean unobstructed text zone.',
    typography:
      'Bold high-contrast modern sans-serif title in crisp white with clean visual hierarchy and clear breathing room.',
  }),
  'gradient-glass': Object.freeze({
    id: 'gradient-glass',
    name: 'Gradient Glass',
    description: 'Frosted translucent glassmorphism planes over a rich mesh gradient, refined WWDC product launch vibe.',
    palette: 'luminous cobalt blue, soft iris purple, warm coral mist, frosted translucent glass panels, crisp specular edges',
    artDirection:
      'Refined glassmorphism OpenGraph cover featuring layered frosted translucent glass cards floating over a smooth silky multi-tone mesh gradient, delicate optical refraction and specular rim light, modern flagship software product launch quality.',
    typography:
      'Clean bold modern sans-serif typography with crisp legibility over a softly dimmed frosted focal area and wide safe borders.',
  }),
  'brutalist-mono': Object.freeze({
    id: 'brutalist-mono',
    name: 'Brutalist Mono',
    description: 'High-contrast monochrome black-and-white Swiss brutalist grid, bold technical manifesto aesthetic.',
    palette: 'stark paper off-white (#F6F5F0), solid ink black (#0A0A0A), technical halftone gray',
    artDirection:
      'Bold Swiss neo-brutalist monochrome OpenGraph graphic poster with crisp black structural grid lines, subtle engineering schematic marks, fine technical halftone texture, zero clutter, sharp editorial print contrast and generous outer safe margin.',
    typography:
      'Heavy condensed grotesque headline paired with crisp monospace metadata styling, stark black-on-white contrast.',
  }),
  'cyber-tokyo': Object.freeze({
    id: 'cyber-tokyo',
    name: 'Cyber Tokyo',
    description: 'Atmospheric wet-neon Tokyo night reflections, magenta & cyan cinematic glow, sci-fi / gamedev cover.',
    palette: 'rain-slicked midnight slate, electric neon magenta (#FF2A85), cyan reflections (#00F0FF), crisp tungsten highlights',
    artDirection:
      'Cinematic wet-neon Tokyo night OpenGraph hero backdrop with atmospheric rain-streaked glass reflections, distant bokeh city glow in electric cyan and magenta, dark moody foreground vignette keeping the headline area crystal clear and legible.',
    typography:
      'Sharp futuristic sans-serif title in crisp white with subtle cool rim separation, zero visual clutter over text.',
  }),
});

export const PRESET_IDS = Object.freeze(Object.keys(OG_PRESETS));

export function listPresets() {
  return PRESET_IDS.map((id) => OG_PRESETS[id]);
}

export function getPreset(presetId) {
  const key = String(presetId || '').trim().toLowerCase();
  if (!key || !Object.prototype.hasOwnProperty.call(OG_PRESETS, key)) {
    return null;
  }
  return OG_PRESETS[key];
}

function sanitizePromptText(value, maxLen) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Composes a deterministic, high-contrast OpenGraph / blog hero generation prompt
 * from structured developer inputs and a curated visual preset.
 */
export function buildOgPrompt({
  title = '',
  subtitle = '',
  brand = '',
  preset = DEFAULT_PRESET,
  prompt = '',
  noText = false,
  aspect = DEFAULT_ASPECT,
} = {}) {
  const chosenPreset = getPreset(preset);
  if (!chosenPreset) {
    throw new Error(`Unknown preset '${preset}'. Available presets: ${PRESET_IDS.join(', ')}.`);
  }

  const cleanTitle = sanitizePromptText(title, 180);
  const cleanSubtitle = sanitizePromptText(subtitle, 220);
  const cleanBrand = sanitizePromptText(brand, 80);
  const cleanCustom = sanitizePromptText(prompt, 1000);

  if (!cleanTitle && !cleanCustom) {
    throw new Error('Either --title or --prompt must be provided.');
  }

  const parts = [
    `Studio-grade 2K OpenGraph social preview card (${aspect} widescreen, 1200x630 safe crop composition).`,
    chosenPreset.artDirection,
    `Color palette: ${chosenPreset.palette}.`,
  ];

  if (noText) {
    parts.push(
      'Pure visual background artwork ONLY with zero text, zero letters, zero words, and an uncluttered left-to-center safe zone for HTML headline overlay.',
    );
    if (cleanTitle) {
      parts.push(`Visual theme inspired by the topic: "${cleanTitle}".`);
    }
  } else {
    parts.push(chosenPreset.typography);
    if (cleanTitle) {
      parts.push(`Render exact clean headline text: "${cleanTitle}".`);
    }
    if (cleanSubtitle) {
      parts.push(`Render clean smaller subheadline below: "${cleanSubtitle}".`);
    }
    if (cleanBrand) {
      parts.push(`Render subtle minimal brand label in a corner: "${cleanBrand}".`);
    }
    parts.push('Ensure crisp spelled-correctly typography with generous padding inside safe borders so nothing clips on X, LinkedIn, Slack, or Discord previews.');
  }

  if (cleanCustom) {
    parts.push(`Additional art direction: ${cleanCustom}`);
  }

  parts.push('No watermarks, no stock-photo artifacts, no UI browser chrome.');

  return parts.join(' ');
}
