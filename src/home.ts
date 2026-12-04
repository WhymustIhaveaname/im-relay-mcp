// Slack's Home tab for the bot: how often each feature was used in the past
// day and week.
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

export function usageView(day: Counts, week: Counts) {
  const table = [['', 'Past 24 h', 'Past 7 days'], ...ROWS.map(([label, show]) => [label, show(day), show(week)])]
    .map(([label, d, w]) => `${label.padEnd(19)}${d.padEnd(16)}${w}`)
    .join('\n');
  return {
    type: 'home' as const,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'IM Relay usage' } },
      { type: 'section', text: { type: 'mrkdwn', text: `\`\`\`\n${table}\n\`\`\`` } },
    ],
  };
}
