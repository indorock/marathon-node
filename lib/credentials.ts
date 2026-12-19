import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function encrypt(key: Buffer, uid: number, value: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(String(uid)));
  return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64');
}
export function decrypt(key: Buffer, uid: number, encrypted: string) {
  const buf = Buffer.from(encrypted, 'base64'),
    cipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  cipher.setAAD(Buffer.from(String(uid)));
  cipher.setAuthTag(buf.subarray(-16));
  return Buffer.concat([cipher.update(buf.subarray(12, -16)), cipher.final()]).toString();
}
