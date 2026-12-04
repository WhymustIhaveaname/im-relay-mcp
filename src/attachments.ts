import * as fs from 'fs';
import * as path from 'path';
import { FILES_DIR } from './config';
import type { Reply } from './transport';

// Saves the files that came with a message where the agent can read them,
// and names each saved file, or why it could not be saved, in the text.
export async function withAttachments(
  reply: Reply,
  fetchFile: (ref: string) => Promise<ArrayBuffer>,
  dir = FILES_DIR,
): Promise<Reply> {
  const { attachments, ...rest } = reply;
  if (!attachments?.length) return rest;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lines = [];
  for (const { name, ref } of attachments) {
    try {
      const file = path.join(dir, `${reply.messageId}-${path.basename(name)}`);
      fs.writeFileSync(file, Buffer.from(await fetchFile(ref)), { mode: 0o600 });
      lines.push(`(Attachment: ${file})`);
    } catch (err) {
      lines.push(`(Attachment ${name} could not be saved: ${(err as Error).message})`);
    }
  }
  return { ...rest, text: [rest.text, ...lines].filter(Boolean).join('\n') };
}

// Deletes saved attachments older than `days`.
export function pruneAttachments(days: number, dir = FILES_DIR): void {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const file = path.join(dir, name);
    if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
  }
}
