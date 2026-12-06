import { S3Client, CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3'
import { setTimeout as delay } from 'node:timers/promises'
const env = process.env
const client = new S3Client({
  region: 'us-east-1',
  endpoint: env.S3_ENDPOINT,
  forcePathStyle: true,
  credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
})
const input = { Bucket: env.S3_BUCKET }
for (let attempt = 0; ; attempt++) {
  try {
    try {
      await client.send(new HeadBucketCommand(input))
    } catch {
      await client.send(new CreateBucketCommand(input))
    }
    break
  } catch (error) {
    if (attempt >= 59) throw error
    await delay(1000)
  }
}
