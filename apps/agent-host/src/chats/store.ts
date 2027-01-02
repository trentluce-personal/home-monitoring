import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Chat } from './types.ts';

/** One JSON file per chat, replaced atomically so a crash cannot truncate it. */
export class ChatStore {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  async load(): Promise<Chat[]> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const chats: Chat[] = [];
    for (const name of await readdir(this.directory)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      try {
        chats.push(JSON.parse(await readFile(join(this.directory, name), 'utf8')) as Chat);
      } catch (error) {
        console.error(`agent-host could not read chat record ${name}:`, (error as Error).message);
      }
    }
    return chats;
  }

  async save(chat: Chat): Promise<void> {
    const temporary = join(this.directory, `.${chat.id}.${randomBytes(4).toString('hex')}.tmp`);
    await writeFile(temporary, `${JSON.stringify(chat, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, join(this.directory, `${chat.id}.json`));
  }

  async remove(id: string): Promise<void> {
    await rm(join(this.directory, `${id}.json`), { force: true });
  }
}
