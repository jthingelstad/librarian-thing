import crypto from 'node:crypto';
import { clientSourceIp } from './http.mjs';
import type { LibrarianHttpEvent } from './http.mjs';
import { atRateLimit, checkRateLimit } from './rate-limit.mjs';
import { emailHash, normalizeEmail, stableHash } from './session.mjs';

// The one sign-in standard (Jamie, 2026-12-24: "I dont' want unique signin
// limit enforcement per"), the same numbers in every product that emails a
// code (Elixir, the thingelstad.com MCP, Thingy, Release Notes, Road Sign
// Math): change them everywhere or nowhere. A network is an IPv4 address or
// an IPv6 /64.
export const SIGNIN_LIMITS = {
  /** Emails an hour: to one address from one network. */
  place: 5,
  /** Emails an hour: to one address from everywhere. */
  address: 20,
  /** Emails an hour: from one network, to any address. */
  network: 20,
  /** Emails an hour, all together, to addresses that have not used Thingy. */
  newAddresses: 200,
  /** Wrong codes a day for one address: from one network, and from everywhere. */
  wrongPerPlace: 20,
  wrongPerAddress: 100
} as const;

const DAY_SECONDS = 24 * 60 * 60;
const GMAIL = new Set(['gmail.com', 'googlemail.com']);

/**
 * The network an address is on: the IPv4 address, or the IPv6 /64, written
 * out in full first so one network has one name however it was shortened.
 */
export function network(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = (ip.toLowerCase().split('%')[0] || '').split('::');
  const front = head ? head.split(':') : [];
  const back = tail ? tail.split(':') : [];
  // An IPv4 tail (::ffff:192.0.2.7) stands for two groups.
  const backLength = back.length + (back.at(-1)?.includes('.') ? 1 : 0);
  const groups =
    tail === undefined
      ? front
      : [...front, ...Array<string>(Math.max(0, 8 - front.length - backLength)).fill('0'), ...back];
  const first = groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, ''));
  while (first.length < 4) first.push('0');
  return `${first.join(':')}::/64`;
}

/**
 * The address the email limits count: without a +tag and, at Gmail, without
 * dots, because every one of those reaches the same inbox.
 */
export function limitAddress(raw: string): string {
  const email = normalizeEmail(raw);
  const at = email.lastIndexOf('@');
  const domain = GMAIL.has(email.slice(at + 1)) ? 'gmail.com' : email.slice(at + 1);
  const local = email.slice(0, at);
  const bare = local.split('+')[0] || local;
  return `${domain === 'gmail.com' ? bare.replaceAll('.', '') || bare : bare}@${domain}`;
}

/**
 * Who a guest is to the guest limits: their network, not their address. One
 * phone holds a whole IPv6 /64, and counted by address it could take the three
 * free questions again from each one, and every guest's 25 with them. Empty
 * when the address is unknown.
 */
export function guestIdentity(event: LibrarianHttpEvent): string {
  const ip = clientSourceIp(event);
  return ip
    ? crypto
        .createHash('sha256')
        .update(network(String(ip)))
        .digest('hex')
        .slice(0, 32)
    : '';
}

const networkHash = (event: LibrarianHttpEvent) => stableHash(network(clientSourceIp(event) || 'unknown'));

/** One ask for a sign-in email from this network, whatever the address. Counted before anyone is looked up. */
export function signinNetworkAllowed(event: LibrarianHttpEvent) {
  return checkRateLimit(`signin#network:${networkHash(event)}`, SIGNIN_LIMITS.network);
}

/**
 * One sign-in email to this address. The place is counted first, so a
 * stranger who asks for a reader's address spends their own five of it.
 * Only an address new to Thingy counts toward the ceiling on new ones.
 */
export async function signinMailLimit(
  email: string,
  event: LibrarianHttpEvent,
  isNew: boolean
): Promise<'' | 'place' | 'address' | 'new'> {
  const inbox = emailHash(limitAddress(email));
  if (!(await checkRateLimit(`signin#place:${inbox}:${networkHash(event)}`, SIGNIN_LIMITS.place))) return 'place';
  if (!(await checkRateLimit(`signin#address:${inbox}`, SIGNIN_LIMITS.address))) return 'address';
  if (isNew && !(await checkRateLimit('signin#new', SIGNIN_LIMITS.newAddresses))) return 'new';
  return '';
}

function wrongCodeKeys(email: string, event: LibrarianHttpEvent) {
  const address = `signin#wrong:${emailHash(email)}`;
  return { address, place: `${address}:${networkHash(event)}` };
}

/** Whether the day's wrong codes for this address are used up. Then no code is looked at, right or wrong. */
export async function wrongCodesUsedUp(email: string, event: LibrarianHttpEvent) {
  const { address, place } = wrongCodeKeys(email, event);
  return (
    (await atRateLimit(place, SIGNIN_LIMITS.wrongPerPlace, DAY_SECONDS)) ||
    (await atRateLimit(address, SIGNIN_LIMITS.wrongPerAddress, DAY_SECONDS))
  );
}

export async function countWrongCode(email: string, event: LibrarianHttpEvent) {
  const { address, place } = wrongCodeKeys(email, event);
  await checkRateLimit(place, SIGNIN_LIMITS.wrongPerPlace, DAY_SECONDS);
  await checkRateLimit(address, SIGNIN_LIMITS.wrongPerAddress, DAY_SECONDS);
}
