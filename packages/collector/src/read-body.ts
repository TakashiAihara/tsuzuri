/**
 * The body of a response, as far as `maxBytes`. What is beyond is not
 * downloaded, and `complete` says that there was more.
 */
export async function readBody(
  response: Response,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<{ bytes: Uint8Array; complete: boolean }> {
  const pieces: Uint8Array[] = [];
  let length = 0;
  for await (const piece of response.body ?? []) {
    pieces.push(piece);
    length += piece.length;
    // Leaving the loop cancels the rest of the download.
    if (length > maxBytes) {
      return { bytes: Buffer.concat(pieces).subarray(0, maxBytes), complete: false };
    }
  }
  return { bytes: Buffer.concat(pieces), complete: true };
}
