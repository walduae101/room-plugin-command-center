function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

/** Names that only a home or company network, this computer or a cloud host can resolve. */
const PRIVATE_NAME_RE =
  /(?:^|\.)(?:internal|local|localhost|lan|home|corp|home\.arpa|metadata\.goog)$/;

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  // Of the IPv6 addresses only 2000::/3 is routed on the public internet. The rest is loopback,
  // link-local, private or wraps an IPv4 address.
  if (host.includes(":")) return !/^[23][0-9a-f]{3}:/.test(host);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isPrivateOrReservedIpv4(host);
  // A name without a dot (localhost, router) never leads outside.
  return !host.includes(".") || PRIVATE_NAME_RE.test(host);
}

/**
 * An address an agent may hand to the owner or to the team: https on a public host, without a
 * sign-in inside it. `thisComputer` also allows a program that runs on this computer, such as a
 * development server. Returns the address and the host as the browser reads them.
 */
export function webAddress(
  raw: string | null | undefined,
  opts: { thisComputer?: boolean } = {},
): { href: string; host: string } | null {
  try {
    const url = new URL((raw ?? "").trim());
    if (url.username || url.password) return null;
    const allowed =
      url.protocol === "https:"
        ? !isPrivateHost(url.hostname)
        : Boolean(opts.thisComputer) &&
          url.protocol === "http:" &&
          /^(?:localhost|127\.0\.0\.1)$/.test(url.hostname) &&
          Number(url.port) >= 1024;
    return allowed ? { href: url.href, host: url.host } : null;
  } catch {
    return null;
  }
}
