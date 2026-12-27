/** Case- and accent-insensitive comparison key: "José Núñez" and "jose nunez" match. */
export function fold(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Whether a person would call two names the same: case, spaces, invisible characters and the
 * accents of Latin, Greek and Cyrillic letters make no difference. For changes, where `fold` is too
 * loose: it also drops signs that make another word in other scripts ("ビール" and "ビル").
 */
export const sameName = (a: string, b: string) => nameKey(a) === nameKey(b);

/** Whether there is nothing to see in a name, even if it is made of characters. */
export const isBlank = (name: string) => nameKey(name) === "";

const nameKey = (name: string) =>
  name
    .normalize("NFD")
    .replace(
      /(?<=[\p{sc=Latin}\p{sc=Greek}\p{sc=Cyrillic}]\p{M}*)\p{M}|\p{Default_Ignorable_Code_Point}|\p{Cf}/gu,
      "",
    )
    .toLowerCase()
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();

/**
 * A name on one line, without what cannot be seen in it or turns the text around. What joins emojis
 * or Persian letters stays, and what makes the flag of Scotland.
 */
export const plainName = (name: string) =>
  name
    .replace(/[\s\p{Cc}]+/gu, " ")
    .replace(/(?!\u200c|\u200d|[\u{e0020}-\u{e007f}])\p{Cf}/gu, "")
    .replace(/ +/g, " ")
    .trim();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value.trim());
}

/** Escapes SQL LIKE wildcards so user text is matched literally, then wraps it for "contains". */
export function containsPattern(value: string): string {
  return `%${value.trim().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}
