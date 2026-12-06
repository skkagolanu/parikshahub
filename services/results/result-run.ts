import type { PoolClient } from 'pg';
import { emit } from '../../packages/runtime.ts';
import { lockExam } from './ingestion.ts';
import { rank, type Sheet, type AnswerKey } from './scoring.ts';

export async function scorePending(c: PoolClient, exam: string, correlation: string) {
  await lockExam(c,exam);
  const keys = await c.query('SELECT * FROM exam_keys WHERE exam=$1 AND NOT scored ORDER BY version',[exam]);
  if (!keys.rowCount) return;
  const roster = (await c.query('SELECT expected_count FROM exam_rosters WHERE exam=$1',[exam])).rows[0];
  if (!roster || (await c.query('SELECT 1 FROM scan_conflicts WHERE exam=$1 LIMIT 1',[exam])).rowCount) return;
  const sheets = (await c.query<Sheet>(`SELECT candidate AS "candidateId",shift,dob::text,answers,image_hash AS "imageHash"
    FROM attendance JOIN scanned_sheets USING(exam,candidate) WHERE exam=$1 ORDER BY candidate`,[exam])).rows;
  if (sheets.length !== roster.expected_count) return;
  for (const key of keys.rows) {
    const previous = (await c.query(`SELECT k.paper,m.candidate,m.detail FROM exam_keys k
      JOIN scored_marks m USING(exam,version) WHERE k.exam=$1 AND k.version=$2`,[exam,key.version-1])).rows;
    const prior = new Map(previous.map(r => [r.candidate,r]));
    const marks = rank(sheets,key.paper as AnswerKey).map(row => {
      const last = prior.get(row.candidateId);
      const changes = [];
      if (last) {
        for (let i=0;i<row.answers.length;i++) {
          const before:string[] = last.paper[row.shift][i];
          const after:string[] = key.paper[row.shift][i];
          if (before.join('') !== after.join('')) changes.push({
            question:i+1, answer:row.answers[i], before, after,
            previousMarks:last.detail.quarters[i]/4, marks:row.quarters[i]!/4
          });
        }
      }
      return {
        ...row, version:key.version, reason:key.reason, changes,
        previous:last ? {raw:last.detail.raw,normalised:last.detail.normalised,rank:last.detail.rank} : null,
        normalisationVersion:`population-zscore-v1/key-${key.version}`
      };
    });
    await c.query(`INSERT INTO scored_marks SELECT $1,$2,value->>'candidateId',value
      FROM jsonb_array_elements($3::jsonb)`,[exam,key.version,JSON.stringify(marks)]);
    await c.query('UPDATE exam_keys SET scored=true WHERE exam=$1 AND version=$2',[exam,key.version]);
    await emit(c,'scores.ready',{examId:exam,version:key.version,count:marks.length},correlation);
  }
}
