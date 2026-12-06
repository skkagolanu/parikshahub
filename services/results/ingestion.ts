import { z } from 'zod'
import type { PoolClient } from 'pg'
import { emit, getObject, putObject } from '../../packages/runtime.ts'
import { decodeSheet, sha256 } from './sheet-image.ts'

export async function lockExam(c: PoolClient, exam: string) {
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [exam])
}

export const chunkKey = (upload: string, position: number, hash: string) =>
  `chunks/${upload}/${position}-${hash}`
export const imageKey = (hash: string) => `sheets/${hash}.pbm`

const batch = z
  .array(
    z.object({
      candidateId: z.string().min(1).max(150),
      image: z.string().min(1).max(8192),
    }),
  )
  .min(1)
  .max(3000)

export async function ingest(c: PoolClient, id: string, correlation: string) {
  const upload = (await c.query('SELECT * FROM scan_uploads WHERE id=$1 FOR UPDATE', [id])).rows[0]
  if (!upload || upload.state !== 'queued') return
  await lockExam(c, upload.exam)
  const chunks = await c.query('SELECT * FROM scan_chunks WHERE upload=$1 ORDER BY position', [id])
  const parts: Buffer[] = []
  for (const chunk of chunks.rows) {
    const bytes = await getObject(chunkKey(id, chunk.position, chunk.hash))
    if (sha256(bytes) !== chunk.hash) throw new Error('Stored chunk failed checksum')
    parts.push(bytes)
  }
  const bytes = Buffer.concat(parts)
  let decoded: { candidateId: string; bytes: Buffer; answers: string; hash: string }[]
  try {
    if (sha256(bytes) !== upload.hash) throw new Error('Batch checksum mismatch')
    decoded = batch.parse(JSON.parse(bytes.toString())).map((entry) => {
      const bytes = Buffer.from(entry.image, 'base64')
      return { candidateId: entry.candidateId, bytes, answers: decodeSheet(bytes), hash: sha256(bytes) }
    })
    const known = await c.query(
      'SELECT candidate FROM attendance WHERE exam=$1 AND candidate=ANY($2::text[])',
      [upload.exam, decoded.map((row) => row.candidateId)],
    )
    const roster = new Set(known.rows.map((row) => row.candidate))
    if (decoded.some((row) => !roster.has(row.candidateId)))
      throw new Error('Candidate outside attendance roster')
  } catch (error) {
    await c.query("UPDATE scan_uploads SET state='rejected', error=$2 WHERE id=$1", [
      id,
      error instanceof Error ? error.message.slice(0, 256) : 'Invalid batch',
    ])
    return
  }
  for (const sheet of decoded) {
    await putObject(imageKey(sheet.hash), sheet.bytes, 'image/x-portable-bitmap')
    const inserted = await c.query(
      `INSERT INTO scanned_sheets VALUES($1,$2,$3,$4)
      ON CONFLICT DO NOTHING RETURNING candidate`,
      [upload.exam, sheet.candidateId, sheet.hash, sheet.answers],
    )
    if (!inserted.rowCount) {
      await c.query(
        `INSERT INTO scan_conflicts
        SELECT exam,candidate,$3 FROM scanned_sheets WHERE exam=$1 AND candidate=$2 AND image_hash<>$3
        ON CONFLICT DO NOTHING`,
        [upload.exam, sheet.candidateId, sheet.hash],
      )
    }
  }
  await c.query("UPDATE scan_uploads SET state='accepted',sheet_count=$2 WHERE id=$1", [id, decoded.length])
  await emit(c, 'scans.accepted', { examId: upload.exam, uploadId: id }, correlation)
}
