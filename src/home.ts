// How often each feature was used in the past day and week: the bot's Home
// tab on Slack, its /home command on Telegram.
type Counts = Record<string, number>;

const n = (counts: Counts, kind: string) => counts[kind] ?? 0;
const outcomes = (counts: Counts, prefix: string) =>
  `${n(counts, `${prefix}_received`)} 👌 ${n(counts, `${prefix}_gone`)} 👻 ${n(counts, `${prefix}_failed`)} 🤯`;

const ROWS: [string, (counts: Counts) => string][] = [
  ['Reports', c => String(n(c, 'report'))],
  ['Petitions', c => String(n(c, 'petition'))],
  ['  answered', c => String(n(c, 'petition_answered'))],
  ['Files', c => String(n(c, 'file'))],
  ['Replies to agents', c => outcomes(c, 'reply')],
  ['Direct messages', c => outcomes(c, 'dm')],
];

// What the reactions on replies mean.
export const LEGEND =
  "👀 received, on its way   👌 delivered   👻 the agent's session was gone   🤯 not delivered: something went wrong";

export function usageTable(day: Counts, week: Counts): string {
  return [['', 'Past 24 h', 'Past 7 days'], ...ROWS.map(([label, show]) => [label, show(day), show(week)])]
    .map(([label, d, w]) => `${label.padEnd(19)}${d.padEnd(16)}${w}`)
    .join('\n');
}

export function usageView(table: string) {
  return {
    type: 'home' as const,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'IM Relay usage' } },
      { type: 'section', text: { type: 'mrkdwn', text: `\`\`\`\n${table}\n\`\`\`` } },
      { type: 'context', elements: [{ type: 'plain_text', text: LEGEND }] },
    ],
  };
}
