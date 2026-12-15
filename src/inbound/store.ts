import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export interface ObjectStore {
  get(key: string): Promise<Buffer>;
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** Time-limited download URL for an object. */
  presignGet(key: string, ttlSeconds: number, filename?: string): Promise<string>;
}

export class S3Store implements ObjectStore {
  private readonly s3: S3Client;
  constructor(region: string, private readonly bucket: string) {
    this.s3 = new S3Client({ region });
  }
  async get(key: string): Promise<Buffer> {
    const out = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!out.Body) throw new Error("empty S3 body for " + key);
    return Buffer.from(await out.Body.transformToByteArray());
  }
  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }
  presignGet(key: string, ttlSeconds: number, filename?: string): Promise<string> {
    return getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(filename ? { ResponseContentDisposition: `attachment; filename="${filename.replace(/[^\w.\- ]/g, "_")}"` } : {}),
      }),
      { expiresIn: ttlSeconds },
    );
  }
}

/** Filesystem store for development and tests. Download links are HMAC-signed and served by `GET /files/*`. */
export class LocalStore implements ObjectStore {
  constructor(private readonly dir: string, private readonly baseUrl: string, private readonly secret: string) {}
  private path(key: string): string {
    const p = normalize(join(this.dir, key));
    if (!p.startsWith(normalize(this.dir))) throw new Error("bad key");
    return p;
  }
  async get(key: string): Promise<Buffer> {
    return readFile(this.path(key));
  }
  async put(key: string, body: Buffer): Promise<void> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body);
  }
  private sig(key: string, exp: number): string {
    return createHmac("sha256", this.secret).update(`${key}\n${exp}`).digest("hex");
  }
  async presignGet(key: string, ttlSeconds: number): Promise<string> {
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    return `${this.baseUrl}/files/${encodeURIComponent(key)}?exp=${exp}&sig=${this.sig(key, exp)}`;
  }
  verify(key: string, exp: number, sig: string): boolean {
    if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;
    const a = Buffer.from(this.sig(key, exp));
    const b = Buffer.from(sig);
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
