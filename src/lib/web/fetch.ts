import { lookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import { USER_AGENT } from "@/lib/web/agent";

/**
 * Fetches public web pages for the companion, and nothing else. It refuses
 * anything that could reach a private network (localhost, 10.x, 169.254.x,
 * the cloud metadata address and so on): every address a name resolves to
 * is checked at the moment of connecting, so a name that resolves somewhere
 * public and then somewhere private cannot slip through, and every redirect
 * is checked again. Only http and https on their usual ports, at most a few
 * redirects, a size cap and a time limit.
 */

export class BlockedUrlError extends Error {}

const DEFAULT_MAX_BYTES = 1_500_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_REDIRECTS = 4;

/** Content worth reading as text. Images, PDFs and downloads are refused. */
const READABLE = /^(text\/(html|plain|xml|calendar)|application\/(xhtml\+xml|json|ld\+json|xml|rss\+xml|atom\+xml))/i;

function ipv4Public(address: string): boolean {
  const [a, b, c] = address.split(".").map(Number);
  if (a === 0 || a === 10 || a === 127) return false; // this network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // protocol assignments, documentation
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // documentation
  if (a === 203 && b === 0 && c === 113) return false; // documentation
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/** The eight 16-bit groups of an IPv6 address, with an IPv4 tail ("::ffff:1.2.3.4") turned into two groups. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase().replace(/%.*$/, "");
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number);
    text = `${text.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest].map((g) => parseInt(g, 16));
  return groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

function ipv6Public(address: string): boolean {
  const g = ipv6Groups(address);
  if (!g) return false;
  // IPv4 written as IPv6 is judged as IPv4, however it is spelt: ::ffff:10.0.0.1 and ::ffff:a00:1 are the same address.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return ipv4Public(`${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`);
  }
  // Otherwise only global unicast (2000::/3). That leaves out loopback, unspecified, unique local,
  // link-local, multicast and the NAT64 prefix (64:ff9b::), which can all lead inside.
  if ((g[0] & 0xe000) !== 0x2000) return false;
  if (g[0] === 0x2002) return false; // 6to4 carries an IPv4 address
  if (g[0] === 0x2001 && (g[1] < 0x200 || g[1] === 0xdb8)) return false; // Teredo and other special use, documentation
  return true;
}

/** Whether an IP address is on the public internet. */
export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return ipv4Public(address);
  if (version === 6) return ipv6Public(address);
  return false;
}

const BLOCKED_NAMES = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain)$/i;

/** The URL, if it is one this fetcher may open; throws BlockedUrlError otherwise. */
export function checkUrl(raw: string, base?: string): URL {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw new BlockedUrlError("That is not a web address.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedUrlError("Only http and https pages can be opened.");
  if (url.username || url.password) throw new BlockedUrlError("Addresses with a login in them are not opened.");
  if (url.port && url.port !== "80" && url.port !== "443") throw new BlockedUrlError("Only the usual web ports are opened.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw new BlockedUrlError("That address is not on the public internet.");
  } else if (!host.includes(".") || BLOCKED_NAMES.test(host)) {
    throw new BlockedUrlError("That address is not on the public internet.");
  }
  url.hash = "";
  return url;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** dns.lookup that refuses names resolving to any non-public address. Exported for tests. */
export function publicLookup(hostname: string, options: { all?: boolean } & object, callback: LookupCallback): void {
  lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "");
    const list = addresses as LookupAddress[];
    if (list.length === 0 || list.some((a) => !isPublicAddress(a.address))) {
      return callback(Object.assign(new BlockedUrlError(`${hostname} is not on the public internet.`), { code: "EBLOCKED" }), "");
    }
    if (options.all) callback(null, list);
    else callback(null, list[0].address, list[0].family);
  });
}

export interface FetchedText {
  /** Where the content finally came from, after redirects. */
  url: string;
  status: number;
  contentType: string;
  text: string;
  /** True when the page was longer than the size cap and was cut. */
  truncated: boolean;
}

export interface FetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  accept?: string;
  /** Whether a redirect to this address may be followed. Default: any public address. */
  canFollow?: (url: string) => boolean;
}

/** The last two labels of a host name ("www.mfa.org" -> "mfa.org"), close enough to "the same site" here. */
export function siteOf(raw: string): string | null {
  try {
    return new URL(raw).hostname.toLowerCase().split(".").slice(-2).join(".");
  } catch {
    return null;
  }
}

export interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  truncated: boolean;
}

export type RequestOptions = Required<Omit<FetchOptions, "canFollow">>;

/** One request, without following redirects. Tests swap this for a fake; the app always uses requestOnce. */
export type Transport = (url: URL, options: RequestOptions, signal: AbortSignal) => Promise<RawResponse>;

function requestOnce(url: URL, options: RequestOptions, signal: AbortSignal): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const req = client.request(
      url,
      {
        method: "GET",
        lookup: publicLookup as unknown as typeof lookup,
        signal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: options.accept,
          "Accept-Encoding": "gzip, deflate, br",
          "Accept-Language": "en-US,en;q=0.8",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          resolve({ status, headers: res.headers, body: Buffer.alloc(0), truncated: false });
          return;
        }
        const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase();
        let stream: Readable = res;
        if (encoding.includes("br")) stream = res.pipe(zlib.createBrotliDecompress());
        else if (encoding.includes("gzip")) stream = res.pipe(zlib.createGunzip());
        else if (encoding.includes("deflate")) stream = res.pipe(zlib.createInflate());

        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        stream.on("data", (chunk: Buffer) => {
          if (truncated) return;
          const room = options.maxBytes - size;
          if (chunk.length >= room) {
            chunks.push(chunk.subarray(0, room));
            size += room;
            truncated = true;
            res.destroy();
            resolve({ status, headers: res.headers, body: Buffer.concat(chunks), truncated });
            return;
          }
          chunks.push(chunk);
          size += chunk.length;
        });
        stream.on("end", () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks), truncated }));
        stream.on("error", (err) => (truncated ? undefined : reject(err)));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function decode(body: Buffer, contentType: string): string {
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1]?.toLowerCase() ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

/** GETs a public page as text, following redirects, within the limits. */
export async function fetchPublicText(
  rawUrl: string,
  opts: FetchOptions = {},
  transport: Transport = requestOnce,
): Promise<FetchedText> {
  const options: RequestOptions = {
    maxBytes: opts.maxBytes ?? DEFAULT_MAX_BYTES,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRedirects: opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
    accept: opts.accept ?? "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5",
  };
  const signal = AbortSignal.timeout(options.timeoutMs);
  let url = checkUrl(rawUrl);

  for (let hop = 0; ; hop++) {
    let res: RawResponse;
    try {
      res = await transport(url, options, signal);
    } catch (err) {
      if (err instanceof BlockedUrlError) throw err;
      const code = (err as { code?: string }).code;
      if (code === "EBLOCKED") throw new BlockedUrlError(`${url.hostname} is not on the public internet.`);
      if ((err as Error).name === "AbortError" || (err as Error).name === "TimeoutError") {
        throw new Error("The page took too long to answer.");
      }
      if (code === "ENOTFOUND") throw new Error(`${url.hostname} could not be found.`);
      throw new Error(`The page could not be reached (${code ?? (err as Error).message}).`);
    }

    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (hop >= options.maxRedirects) throw new Error("The page redirected too many times.");
      const next = checkUrl(String(res.headers.location), url.toString());
      const sameSite = siteOf(next.toString()) === siteOf(url.toString());
      if (!sameSite && opts.canFollow && !opts.canFollow(next.toString())) {
        throw new BlockedUrlError(`The page sent the reader on to ${next.hostname}, which was not followed.`);
      }
      url = next;
      continue;
    }
    const contentType = String(res.headers["content-type"] ?? "text/html");
    if (res.status >= 400) throw new Error(`The site answered with an error (${res.status}).`);
    if (!READABLE.test(contentType)) {
      throw new Error(`That address is not a readable page (${contentType.split(";")[0]}).`);
    }
    return { url: url.toString(), status: res.status, contentType, text: decode(res.body, contentType), truncated: res.truncated };
  }
}
