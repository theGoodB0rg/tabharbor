// Compact rendering of structured results. A uniform array of flat records is emitted as one header line plus one
// tab-separated row each, instead of repeating every key in JSON. Everything else is compact JSON (never pretty-
// printed). This is the only place output formatting lives, so eval and any list tool share it. No dependency.

const isFlat = (o) => o && typeof o === 'object' && !Array.isArray(o)
  && Object.values(o).every((v) => v === null || ['string', 'number', 'boolean'].includes(typeof v));
const cell = (v) => {
  if (v === null) return '';
  const s = String(v);
  return /[\t\n\r"]/.test(s) ? JSON.stringify(s) : s;   // only values that would break the layout get quoted
};

/** Render a value an agent should read. Strings pass through; uniform record arrays tabularise; else compact JSON. */
export function toText(value) {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length >= 2 && value.every(isFlat)) {
    const keys = Object.keys(value[0]);
    const uniform = value.every((o) => { const k = Object.keys(o); return k.length === keys.length && k.every((x) => keys.includes(x)); });
    if (uniform && keys.length) {
      return `${value.length} rows · columns (tab-separated): ${keys.join(', ')}\n`
        + value.map((o) => keys.map((k) => cell(o[k])).join('\t')).join('\n');
    }
  }
  try { return JSON.stringify(value); } catch { return String(value); }
}
