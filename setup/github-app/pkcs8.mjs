// Turns the PKCS#1 private key that GitHub hands out ("BEGIN RSA PRIVATE KEY") into the PKCS#8 form the Worker
// needs ("BEGIN PRIVATE KEY"), without openssl. Pure functions, used by the helper page and by the tests.
// PKCS#8 = SEQUENCE { INTEGER 0, SEQUENCE { OID rsaEncryption, NULL }, OCTET STRING { <the PKCS#1 bytes> } }.

const RSA_ALGORITHM_ID = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];

function derLength(n) {
  if (n < 0x80) return [n];
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 255);
  return [0x80 | bytes.length, ...bytes];
}

export function pkcs1ToPkcs8Der(pkcs1) {
  const inner = [0x02, 0x01, 0x00, ...RSA_ALGORITHM_ID, 0x04, ...derLength(pkcs1.length), ...pkcs1];
  return Uint8Array.from([0x30, ...derLength(inner.length), ...inner]);
}

export function pemToDer(pem, label) {
  const m = new RegExp('-----BEGIN ' + label + '-----([^-]+)-----END ' + label + '-----').exec(pem); // base64 has no "-" or backslash
  if (!m) return null;
  try {
    return Uint8Array.from(atob(m[1].replace(/\s+/g, '')), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export function derToPem(der, label) {
  let bin = '';
  for (const b of der) bin += String.fromCharCode(b);
  const lines = btoa(bin).match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`;
}

/** Accepts either form and always returns a PKCS#8 PEM. Throws a readable error for anything else. */
export function toPkcs8Pem(pem) {
  const text = String(pem);
  if (/-----BEGIN PRIVATE KEY-----/.test(text)) {
    const der = pemToDer(text, 'PRIVATE KEY');
    if (!der) throw new Error('The private key is damaged.');
    return derToPem(der, 'PRIVATE KEY');
  }
  const pkcs1 = pemToDer(text, 'RSA PRIVATE KEY');
  if (!pkcs1) throw new Error('This is not an RSA private key in PEM form.');
  return derToPem(pkcs1ToPkcs8Der(pkcs1), 'PRIVATE KEY');
}
