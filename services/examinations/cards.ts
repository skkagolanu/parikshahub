import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import PDFDocument from 'pdfkit'
import QRCode from 'qrcode'
import type { PoolClient } from 'pg'
import { db, getObject, putObject } from '../../packages/runtime.ts'
import type { Applicant, Seat } from './allocation.ts'

interface CardInput {
  examId: string
  candidateId: string
  seat: Seat
  token: string
  photoKey: string
}

async function renderCard(card: CardInput): Promise<Buffer> {
  const origin = process.env.PUBLIC_EXAMS_URL ?? 'http://localhost:4102'
  const [photo, qr] = await Promise.all([
    getObject(card.photoKey),
    QRCode.toBuffer(new URL('/verify/' + card.token, origin).href, { width: 150 }),
  ])
  const doc = new PDFDocument({
    size: 'A5',
    margin: 32,
    info: { Title: 'Examination admit card', Subject: card.candidateId },
  })
  const result = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    doc.on('data', (chunk) => chunks.push(chunk))
    doc.on('error', reject)
    doc.on('end', () => resolve(Buffer.concat(chunks)))
  })
  doc.fontSize(20).text('ParikshaHub | Admit card')
  doc
    .moveDown()
    .fontSize(12)
    .text('Exam: ' + card.examId)
  doc.text('Candidate: ' + card.candidateId)
  doc.text('Centre: ' + card.seat.centre)
  doc.text('District: ' + card.seat.district)
  doc.text('Shift: ' + card.seat.shift + '    Seat: ' + card.seat.number)
  doc.moveDown().image(photo, { fit: [80, 95] })
  doc.moveDown().image(qr, { width: 100 })
  doc.end()
  return result
}

function objectMissing(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } }
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404
}

export async function buildCard(c: PoolClient, examId: string, candidateId: string) {
  const { rows } = await c.query(
    `SELECT a.token,a.object_key,s.seat AS seat,e.applicant
    FROM assignments a JOIN seat_inventory s USING (exam_id,centre,shift,number)
    JOIN eligible_applicants e USING (exam_id,candidate_id)
    WHERE a.exam_id=$1 AND a.candidate_id=$2 FOR UPDATE OF a`,
    [examId, candidateId],
  )
  const row = rows[0]
  if (!row) throw new Error('Assignment missing')
  if (row.object_key) return
  const key = 'admit-cards/' + row.token + '.pdf'
  let pdf: Buffer
  try {
    pdf = await getObject(key)
  } catch (err) {
    if (!objectMissing(err)) throw err
    const applicant: Applicant = row.applicant
    const generated = await renderCard({
      examId,
      candidateId,
      seat: row.seat,
      token: row.token,
      photoKey: applicant.photoKey,
    })
    await putObject(key, generated, 'application/pdf')
    pdf = await getObject(key)
    if (!generated.equals(pdf)) throw new Error('Stored card differs from rendered PDF')
  }
  if (process.env.ENABLE_FAULTS === '1') {
    const fired = await db.query(
      `UPDATE card_crash_faults SET armed=false,worker=$2,
      candidate_id=$3,fired_at=now() WHERE exam_id=$1 AND armed AND after_ready <=
      (SELECT count(*) FROM assignments WHERE exam_id=$1 AND object_key IS NOT NULL) RETURNING exam_id`,
      [examId, hostname(), candidateId],
    )
    if (fired.rowCount) process.kill(process.pid, 'SIGKILL')
  }
  if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('Unreadable card')
  const hash = createHash('sha256').update(pdf).digest('hex')
  await c.query('UPDATE assignments SET object_key=$3,object_hash=$4 WHERE exam_id=$1 AND candidate_id=$2', [
    examId,
    candidateId,
    key,
    hash,
  ])
}
