export function encodeSheet(answers: string) {
  if (!/^[ABCD-]{150}$/.test(answers)) throw new RangeError('Expected 150 answers')
  const rows = Array.from(answers, (answer) =>
    Array.from('ABCD', (choice) => (choice === answer ? '1' : '0')).join(' '),
  )
  return Buffer.from('P1\n4 150\n' + rows.join('\n') + '\n')
}
