/**
 * Secrets a rule may name.
 *
 * A rule is recorded in the storage and shown by the API, so a key for an API
 * must not be in one. It says `${GITHUB}` instead, and whoever does the
 * fetching puts the value in. This is only how one is written; where the values
 * are is the collector's business.
 */

/** Without a "{" inside, so that many open ones are not each looked through to the end. */
const REFERENCE = /\$\{([^{}]*)\}/g;
/** `FETCH_SECRET_X_ORIGIN` is about the secret X, so none is called X_ORIGIN. */
const NAME = /^(?!.*_ORIGIN$)[A-Z][A-Z0-9_]*$/;

/** The names of the secrets a text refers to. */
export function secretReferences(text: string): string[] {
  return [...text.matchAll(REFERENCE)].map((match) => match[1] as string);
}

/** The text with every reference replaced by what `lookUp` gives for the name. */
export function fillSecrets(text: string, lookUp: (name: string) => string): string {
  return text.replace(REFERENCE, (_match, name: string) => lookUp(name));
}

/** Whether every reference in a text is written as one. */
export function secretsWellWritten(text: string): boolean {
  return (
    secretReferences(text).every((name) => NAME.test(name)) &&
    !text.replace(REFERENCE, "").includes("${")
  );
}

/** Names of headers and parameters that carry a credential, going by the name. */
const CREDENTIAL =
  /^(proxy-)?authorization$|^cookie$|(^|[-_.])(key|token|secret|password|passwd|pwd|auth)$|api-?_?key$/i;

/**
 * Whether a value that should only name its secret has one written out: nothing
 * is named, or beside the names there is a run of letters and digits as long
 * as a key. `Bearer` and `session=` are neither.
 */
export function writesCredential(value: string): boolean {
  if (secretReferences(value).length === 0) return true;
  const runs = value.replace(REFERENCE, " ").match(/[\w+/-]{16,}/g) ?? [];
  return runs.some((run) => /\d/.test(run) && /[a-z]/i.test(run));
}

export function namesCredential(name: string): boolean {
  // `accessToken` is `access-token`.
  return CREDENTIAL.test(name.replace(/([a-z\d])([A-Z])/g, "$1-$2"));
}
