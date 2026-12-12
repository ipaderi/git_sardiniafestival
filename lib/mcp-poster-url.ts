import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { detectImageType } from "@/lib/s3";

const maxBytes = 8 * 1024 * 1024;
const supportedImageTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const maxRedirects = 3;

function isPublicIpv4(address: string) {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = octets;
  return !(
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

async function resolvePublicIpv4(hostname: string) {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized === "localhost" || normalized.endsWith(".localhost") || normalized.endsWith(".local") || isIP(normalized) === 6) {
    throw new Error("Il dominio della locandina non è pubblico.");
  }
  const addresses = isIP(normalized) === 4
    ? [{ address: normalized, family: 4 }]
    : await lookup(normalized, { all: true, verbatim: true });
  const publicAddress = addresses.find((entry) => entry.family === 4 && isPublicIpv4(entry.address));
  if (!publicAddress) throw new Error("Il dominio della locandina non risolve verso un indirizzo pubblico IPv4.");
  return publicAddress.address;
}

async function requestImage(url: URL, address: string) {
  const pinnedLookup: LookupFunction = (_hostname, _options, callback) => callback(null, address, 4);
  return new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const request = httpsRequest(url, {
      method: "GET",
      headers: { Accept: "image/jpeg,image/png,image/webp,image/gif" },
      lookup: pinnedLookup,
      family: 4,
      timeout: 15_000,
    }, resolve);
    request.on("timeout", () => request.destroy(new Error("Download della locandina scaduto.")));
    request.on("error", reject);
    request.end();
  });
}

async function download(url: URL, redirects = 0): Promise<Buffer> {
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || url.hash) {
    throw new Error("La locandina deve avere un URL HTTPS pubblico, senza credenziali o porte personalizzate.");
  }
  const address = await resolvePublicIpv4(url.hostname);
  const response = await requestImage(url, address);
  const status = response.statusCode || 0;
  if ([301, 302, 303, 307, 308].includes(status)) {
    const location = response.headers.location;
    response.resume();
    if (!location || redirects >= maxRedirects) throw new Error("Troppi reindirizzamenti nel download della locandina.");
    return download(new URL(location, url), redirects + 1);
  }
  if (status < 200 || status >= 300) {
    response.resume();
    throw new Error("Il server della locandina non ha restituito un'immagine valida.");
  }
  const contentType = response.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (contentType && contentType !== "application/octet-stream" && !supportedImageTypes.has(contentType)) {
    response.resume();
    throw new Error("L'URL della locandina non restituisce JPEG, PNG, WebP o GIF.");
  }
  const contentLength = Number(response.headers["content-length"] || 0);
  if (contentLength > maxBytes) {
    response.destroy();
    throw new Error("La locandina supera il limite di 8 MB.");
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of response) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += bytes.byteLength;
    if (totalBytes > maxBytes) {
      response.destroy();
      throw new Error("La locandina supera il limite di 8 MB.");
    }
    chunks.push(bytes);
  }
  if (!totalBytes) throw new Error("Il file della locandina è vuoto.");
  const bytes = Buffer.concat(chunks, totalBytes);
  const imageType = detectImageType(bytes);
  if (!imageType || !supportedImageTypes.has(imageType.type)) throw new Error("L'URL non contiene una locandina JPEG, PNG, WebP o GIF valida.");
  if (contentType && contentType !== "application/octet-stream" && contentType !== imageType.type) {
    throw new Error("Il formato dichiarato dal server non coincide con il file della locandina.");
  }
  return bytes;
}

export async function fetchPosterFromUrl(value: string) {
  if (value.length > 4096) throw new Error("L'URL della locandina è troppo lungo.");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("URL della locandina non valido."); }
  const bytes = await download(url);
  const imageType = detectImageType(bytes);
  if (!imageType) throw new Error("Il formato della locandina non è supportato.");
  return { bytes, imageType };
}
