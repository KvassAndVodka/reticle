/**
 * Show control, bidi and zero-width characters as escapes. They can make a command look
 * different from what runs. Line breaks and tabs stay as they are.
 */
export function visible(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
    char === '\n' || char === '\t' ? char : `\\u{${char.codePointAt(0)!.toString(16)}}`,
  );
}
