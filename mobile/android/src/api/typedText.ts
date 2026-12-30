/** A sent message as the user typed it: the server appends the notes an "@" reference attached. */
export function typedText(text: string): string {
  return text.split('\n\n<attached-notes>\n')[0];
}
