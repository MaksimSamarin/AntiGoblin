// Netcraze NDW4 interactive sign-in. The router verifies the client and
// the browser verifies the router before completing the login. All three
// hash-wasm components are shipped locally, including their WASM code.
async function ndw4SignIn(login, password, exchange, hash = globalThis.hashwasm) {
  const encode = bytes => btoa(String.fromCharCode(...bytes));
  const decode = (value, size) => {
    if (typeof value !== "string" || value.length > 256) throw new Error("Invalid NDW4 response");
    const bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0));
    if (size && bytes.length !== size) throw new Error("Invalid NDW4 response");
    return bytes;
  };
  const nonce = encode(crypto.getRandomValues(new Uint8Array(16)));
  const first = await exchange("nonce", { login, nonce });
  // The router nonce is opaque printable text, not necessarily Base64.
  // Preserve its exact bytes in the transcript and both subsequent requests.
  if (first.iter !== 2 || first.memcost !== 8 || typeof first.nonce !== "string"
      || !/^[\x21-\x7e]{1,256}$/.test(first.nonce)) {
    throw new Error("Unsupported NDW4 parameters");
  }
  const root = await hash.argon2id({ password, salt: decode(first.salt, 16),
    iterations: first.iter, memorySize: first.memcost, parallelism: 1,
    hashLength: 64, outputType: "binary" });
  async function mac(key, message) {
    const hmac = await hash.createHMAC(hash.createSHA3(512), key);
    return hmac.init().update(message).digest("binary");
  }
  const client = await mac(root, "NDW4 Interactive Client Key");
  const server = await mac(root, "NDW4 Interactive Server Key");
  const stored = (await hash.createSHA3(512)).init().update(client).digest("binary");
  const transcript = [
    `login1=${login},nonce1=${nonce}`,
    `iter2=${first.iter},memcost2=${first.memcost},nonce2=${first.nonce},salt2=${first.salt}`,
    `login3=${login},nonce3=${first.nonce}`
  ].join(";");
  async function proof(text) {
    const mask = await mac(stored, text);
    return encode(client.map((byte, i) => byte ^ mask[i]));
  }
  try {
    const params = { login, nonce: first.nonce };
    const reply = await exchange("proof", { ...params, proof: await proof(transcript) });
    const signature = decode(reply.signature, 64);
    const expected = await mac(server, transcript);
    let difference = 0;
    for (let i = 0; i < expected.length; i++) difference |= expected[i] ^ signature[i];
    if (difference !== 0) throw new Error("NDW4 server signature mismatch");
    return await exchange("finish", { ...params,
      "signature-proof": await proof(`${transcript};signature4=${reply.signature}`) });
  } finally {
    for (const bytes of [root, client, server, stored]) bytes.fill(0);
  }
}
