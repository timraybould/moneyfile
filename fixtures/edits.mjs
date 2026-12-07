import { bookCommand } from "../book/commands.mjs";

export function previewEdit(path, command, input, ...refs) {
  return bookCommand(command, refs, { input: JSON.stringify(input) }, path).token;
}

export function applyEdit(path, command, input, ...refs) {
  const token = previewEdit(path, command, input, ...refs);
  return bookCommand("apply", [token], {}, path);
}
