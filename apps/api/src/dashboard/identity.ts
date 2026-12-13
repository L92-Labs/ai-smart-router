import type { AccessIdentity } from "../auth/access";

export const ACCESS_EMAIL_HEADER = "x-asr-access-email";
export const ACCESS_NAME_HEADER = "x-asr-access-name";
export const ACCESS_UUID_HEADER = "x-asr-access-user-uuid";
export const ACCESS_PROJECT_HEADER = "x-asr-access-project";

function optionalHeader(headers: Headers, name: string, max: number): string | undefined {
  const value = headers.get(name)?.trim();
  if (value === undefined || value.length === 0) return undefined;
  const hasControl = [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
  return value.length <= max && !hasControl ? value : undefined;
}

export function accessIdentityFromHeaders(headers: Headers): AccessIdentity | null {
  const email = optionalHeader(headers, ACCESS_EMAIL_HEADER, 254)?.toLowerCase();
  if (email === undefined || !email.includes("@")) return null;
  return {
    email,
    name: optionalHeader(headers, ACCESS_NAME_HEADER, 200),
    userUuid: optionalHeader(headers, ACCESS_UUID_HEADER, 200),
  };
}

export function stripAccessHeaders(headers: Headers): Headers {
  const clean = new Headers(headers);
  clean.delete(ACCESS_EMAIL_HEADER);
  clean.delete(ACCESS_NAME_HEADER);
  clean.delete(ACCESS_UUID_HEADER);
  clean.delete(ACCESS_PROJECT_HEADER);
  clean.delete("authorization");
  return clean;
}
