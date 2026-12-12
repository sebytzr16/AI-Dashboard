/** Longest paired-device label the rename API accepts. */
export const DEVICE_LABEL_MAX_LENGTH = 40;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
// Bidi overrides/embeddings and zero-width marks can hide or reorder a label.
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** A trimmed, 1-40 character label without control or bidi characters. */
export function validDeviceLabel(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= DEVICE_LABEL_MAX_LENGTH &&
    !CONTROL_CHARACTERS.test(value) && !BIDI_CONTROLS.test(value);
}

function cleanLabelPart(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

/** Android model/family tokens that identify a device reliably enough to label it. */
const ANDROID_DEVICE_FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bSM-[TPX]\d|\bGalaxy Tab\b/i, 'Galaxy Tab'],
  [/\bPixel Tablet\b/i, 'Pixel Tablet'],
  [/\bNexus 7\b/i, 'Nexus 7'],
  [/\bNexus 9\b/i, 'Nexus 9'],
  [/\bNexus 10\b/i, 'Nexus 10'],
  [/\bLenovo (?:TB-|Yoga Tab|Tab\b)/i, 'Lenovo Tab'],
  [/\b(?:Xiaomi|Mi) Pad\b/i, 'Xiaomi Pad'],
  [/\bOnePlus Pad\b/i, 'OnePlus Pad'],
];

function deviceName(userAgent: string): string {
  if (/\biPad\b/i.test(userAgent)) return 'iPad';
  if (/\biPhone\b/i.test(userAgent)) return 'iPhone';
  for (const [pattern, name] of ANDROID_DEVICE_FAMILIES) {
    if (pattern.test(userAgent)) return name;
  }
  if (/\bAndroid\b/i.test(userAgent)) return 'Android tablet';
  if (/\bWindows\b/i.test(userAgent)) return 'Windows PC';
  if (/\b(Macintosh|Mac OS X)\b/i.test(userAgent)) return 'Mac';
  if (/\bLinux\b/i.test(userAgent)) return 'Linux';
  return '';
}

function browserName(userAgent: string): string {
  if (/\bEdg(?:e|A|iOS)?\//.test(userAgent)) return 'Edge';
  if (/\b(OPR\/|Opera\b)/.test(userAgent)) return 'Opera';
  if (/\bSamsungBrowser\//.test(userAgent)) return 'Samsung Internet';
  if (/\b(Firefox|FxiOS)\//.test(userAgent)) return 'Firefox';
  if (/\b(Chrome|CriOS)\//.test(userAgent)) return 'Chrome';
  if (/\bSafari\//.test(userAgent)) return 'Safari';
  return '';
}

/**
 * Friendly default label for a newly paired device, derived only from the
 * request's User-Agent (e.g. "Galaxy Tab (Chrome)"). Unknown clients fall back
 * to a neutral label and never guess a specific model.
 */
export function defaultDeviceLabel(userAgent: string | undefined): string {
  const agent = typeof userAgent === 'string' ? userAgent : '';
  const device = deviceName(agent);
  const browser = browserName(agent);
  const label = cleanLabelPart([device, browser ? `(${browser})` : ''].filter(Boolean).join(' '));
  if (!label) return 'Paired device';
  return label.slice(0, DEVICE_LABEL_MAX_LENGTH).trim() || 'Paired device';
}
