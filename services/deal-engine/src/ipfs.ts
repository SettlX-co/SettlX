const PINATA_PIN_URL = 'https://api.pinata.cloud/pinning/pinFileToIPFS';

function jwt(): string {
  const t = process.env.PINATA_JWT;
  if (!t) throw new Error('PINATA_JWT not set');
  return t;
}

/** Pin an encrypted blob. Returns the CID. */
export async function pinCiphertext(ciphertext: Buffer, name: string): Promise<string> {
  const form = new FormData();
  // Wrap the buffer as a Blob; the filename is metadata only (it's ciphertext).
  form.append('file', new Blob([new Uint8Array(ciphertext)], { type: 'application/octet-stream' }), `${name}.enc`);
  form.append('pinataMetadata', JSON.stringify({ name: `${name}.enc` }));

  const res = await fetch(PINATA_PIN_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwt()}` },
    body: form as any,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Pinata pin failed: ${res.status} ${txt}`);
  }
  const json = await res.json() as { IpfsHash: string };
  return json.IpfsHash;
}

/** Fetch ciphertext back from a gateway by CID. */
export async function fetchCiphertext(cid: string): Promise<Buffer> {
  const gw = (process.env.IPFS_GATEWAY ?? 'https://gateway.pinata.cloud/ipfs').replace(/\/$/, '');
  const res = await fetch(`${gw}/${cid}`);
  if (!res.ok) throw new Error(`IPFS fetch failed: ${res.status} for ${cid}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return buf;
}
