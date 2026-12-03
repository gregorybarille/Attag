/**
 * The changed middle of two strings, by code point: `a` = prefix + removed + suffix, `b` = prefix + added + suffix.
 * Both are compared composed (NFC), so a name stored decomposed is not marked changed from its first accent on.
 */
export interface Diff {
  prefix: string;
  removed: string;
  added: string;
  suffix: string;
}

export function diff(a: string, b: string): Diff {
  const x = Array.from(a.normalize("NFC"));
  const y = Array.from(b.normalize("NFC"));
  let p = 0;
  while (p < x.length && p < y.length && x[p] === y[p]) p++;
  let s = 0;
  while (s < x.length - p && s < y.length - p && x[x.length - 1 - s] === y[y.length - 1 - s]) s++;
  return {
    prefix: x.slice(0, p).join(""),
    removed: x.slice(p, x.length - s).join(""),
    added: y.slice(p, y.length - s).join(""),
    suffix: x.slice(x.length - s).join(""),
  };
}
