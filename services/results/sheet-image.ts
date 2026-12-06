import { createHash } from 'node:crypto';
export const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function decodeSheet(bytes: Buffer) {
  const tokens = bytes.toString('ascii').trim().split(/\s+/);
  if (tokens.length !== 603 || tokens[0] !== 'P1' || tokens[1] !== '4' || tokens[2] !== '150')
    throw new Error('Expected a 4 by 150 monochrome PBM sheet');
  let answers = '';
  for (let i = 3; i < tokens.length; i += 4) {
    const row = tokens.slice(i, i + 4);
    if (row.some(p => p !== '0' && p !== '1') || row.filter(p => p === '1').length > 1)
      throw new Error('Unreadable answer row');
    const index = row.indexOf('1');
    answers += index === -1 ? '-' : 'ABCD'[index];
  }
  return answers;
}
