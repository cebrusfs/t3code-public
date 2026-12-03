// The images of an agent question (D-21) as Markdown, for the Discuss message.

/**
 * The image destination of an absolute path. Markdown image resolution splits a destination at
 * `?` and `#` and decodes `%` escapes, and a line break ends the destination. Percent-encode
 * them, so the destination resolves to the same file.
 */
export function questionImageSource(path: string): string {
  return path.replace(/[%#?\r\n]/g, encodeURIComponent);
}

/** One Markdown image of an absolute path. The angle brackets keep spaces in the path. */
export function questionImageMarkdown(path: string): string {
  const name = path.split(/[\\/]/).at(-1) ?? path;
  const alt = name.replace(/[\\[\]\r\n]/g, (character) =>
    character === "\r" || character === "\n" ? " " : `\\${character}`,
  );
  const destination = questionImageSource(path).replace(/[\\<>]/g, (character) => `\\${character}`);
  return `![${alt}](<${destination}>)`;
}
