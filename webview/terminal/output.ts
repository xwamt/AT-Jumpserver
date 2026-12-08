import { semanticHighlightText } from './semanticHighlight';

interface TerminalWriter {
  write(data: string | Uint8Array): void;
}

export type TerminalOutputMessage =
  | { type?: string; payload?: unknown }
  | { type: 'outputBase64'; payload: string }
  | { type: 'output'; payload: string };

export interface TerminalOutputOptions {
  semanticHighlight?: boolean;
}

export function writeTerminalOutputMessage(
  message: TerminalOutputMessage,
  terminal: TerminalWriter,
  options: TerminalOutputOptions = {}
): boolean {
  if (message.type === 'outputBase64' && typeof message.payload === 'string') {
    const bytes = decodeBase64(message.payload);
    const highlighted = highlightBytes(bytes, options.semanticHighlight === true);
    terminal.write(highlighted ?? bytes);
    return true;
  }
  if (message.type === 'output' && typeof message.payload === 'string') {
    terminal.write(options.semanticHighlight === true ? semanticHighlightText(message.payload) : message.payload);
    return true;
  }
  return false;
}

function decodeBase64(payload: string): Uint8Array {
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * UTF-8 characters do not respect the extension host's 64KB flush boundary.
 * A stateless `TextDecoder` turns a character split across two frames into
 * U+FFFD on both sides; keeping one streaming decoder per terminal preserves
 * the trailing bytes until the next frame completes them.
 */
let terminalOutputDecoder = new TextDecoder('utf-8');

export function resetTerminalOutputDecoder(): void {
  terminalOutputDecoder = new TextDecoder('utf-8');
}

function highlightBytes(bytes: Uint8Array, enabled: boolean): string | undefined {
  if (!enabled) {
    return undefined;
  }

  // Decoding is stateful, so the decoded text must be written even when no
  // rule matches: falling back to the raw bytes would duplicate the bytes the
  // decoder has already consumed from a split character.
  const text = terminalOutputDecoder.decode(bytes, { stream: true });
  return semanticHighlightText(text);
}
