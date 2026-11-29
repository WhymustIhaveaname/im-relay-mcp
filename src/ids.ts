// Prints the destinations this install can send to, ready to paste after --to.
import { WebClient } from '@slack/web-api';
import { loadConfig } from './config';

async function slackIds(token: string): Promise<void> {
  const web = new WebClient(token);
  const auth = await web.auth.test();
  console.log(`Slack, as @${auth.user} in ${auth.team}:`);
  const { members } = await web.users.list({});
  const names = new Map(members?.map(m => [m.id, m.real_name || m.name]));
  const dms = await web.users.conversations({ types: 'im', limit: 200 });
  for (const dm of dms.channels ?? []) {
    if (dm.user !== 'USLACKBOT') console.log(`  slack:${dm.id}\tdirect message with ${names.get(dm.user) ?? dm.user}`);
  }
  try {
    const joined = await web.users.conversations({ types: 'public_channel,private_channel', limit: 200 });
    for (const channel of joined.channels ?? []) {
      console.log(`  slack:${channel.id}\t#${channel.name}`);
    }
  } catch (err) {
    // Listing channels needs the channels:read and groups:read scopes.
    console.log(`  (cannot list channels: ${(err as Error).message})`);
  }
}

async function telegramIds(token: string): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?timeout=0`);
  const data = (await res.json()) as { ok: boolean; description?: string; result?: any[] };
  if (!data.ok) {
    // 409: the daemon is polling; Telegram lets only one process read updates.
    console.log(`Telegram: ${data.description} (stop the daemon with "bin/im-relay stop" and retry)`);
    return;
  }
  console.log('Telegram chats that recently messaged the bot:');
  const seen = new Map<number, string>();
  for (const update of data.result ?? []) {
    const chat = update.message?.chat;
    if (chat) seen.set(chat.id, chat.title ?? [chat.first_name, chat.last_name].filter(Boolean).join(' '));
  }
  if (seen.size === 0) console.log('  none; send the bot a message and retry');
  for (const [id, name] of seen) console.log(`  telegram:${id}\t${name}`);
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.slackBotToken) await slackIds(config.slackBotToken);
  if (config.telegramToken) await telegramIds(config.telegramToken);
}

main().catch(err => {
  console.error((err as Error).message);
  process.exit(1);
});
