export const maxOrderUrl = 2048;

function ipv4(host: string) {
  const parts = host.split(".");
  return parts.length === 4 && parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function ipv6(host: string) {
  let address = host.slice(1, -1);
  if (address.includes(".")) {
    const last = address.lastIndexOf(":");
    if (last < 0 || !ipv4(address.slice(last + 1))) return false;
    address = `${address.slice(0, last + 1)}0:0`;
  }
  const halves = address.split("::");
  const groups = halves.flatMap((half) => half ? half.split(":") : []);
  return groups.every((part) => /^[\da-f]{1,4}$/i.test(part)) &&
    (halves.length === 2 ? groups.length < 8 : halves.length === 1 && groups.length === 8);
}

export function orderLink(value: string | null | undefined) {
  const url = value?.trim();
  if (!url || [...url].length > maxOrderUrl || /[\s\u0000-\u001f\u007f\\<>"`]|%(?![\da-f]{2})/i.test(url)) return null;
  // The LeCodes runtime has no browser URL API. Parse the authority and keep the original path and query intact.
  const match = /^https?:\/\/(\[[\da-f:.]+\]|[^\s\[\]/:?#@]+)(?::(\d{1,5}))?(?=[/?#]|$)/iu.exec(url);
  if (!match || match[2] && Number(match[2]) > 65535) return null;
  const hostname = match[1].toLowerCase().replace(/\.$/, "");
  if (hostname.startsWith("[")) {
    if (!ipv6(hostname)) return null;
  } else if (/^[\d.]+$/.test(hostname)) {
    if (!ipv4(hostname)) return null;
  } else if (hostname.length > 253 || !hostname.split(".").every((label) =>
    /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]{0,61}[\p{L}\p{M}\p{N}])?$/u.test(label))) return null;
  return { url, domain: hostname.replace(/^www\./, "") };
}

export function normalizedOrderUrl(value: string | null | undefined) {
  if (!value?.trim()) return null;
  const link = orderLink(value);
  if (!link) throw { status: 422, error: { code: "VALIDATION_ERROR",
    message: "Укажите корректную ссылку на заказ с http:// или https:// длиной до 2048 символов." } };
  return link.url;
}
