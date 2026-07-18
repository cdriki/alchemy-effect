const parseIpv4 = (address: string): bigint | undefined => {
  const octets = address.split(".");
  if (octets.length !== 4) return undefined;
  let value = 0n;
  for (const octet of octets) {
    if (!/^\d{1,3}$/.test(octet)) return undefined;
    const number = Number(octet);
    if (number > 255) return undefined;
    value = (value << 8n) | BigInt(number);
  }
  return value;
};

const parseIpv6Side = (side: string): number[] | undefined => {
  if (side === "") return [];
  const parts = side.split(":");
  const values: number[] = [];
  for (const [index, part] of parts.entries()) {
    if (part.includes(".")) {
      if (index !== parts.length - 1) return undefined;
      const ipv4 = parseIpv4(part);
      if (ipv4 === undefined) return undefined;
      values.push(Number(ipv4 >> 16n), Number(ipv4 & 0xffffn));
    } else {
      if (!/^[0-9a-f]{1,4}$/i.test(part)) return undefined;
      values.push(Number.parseInt(part, 16));
    }
  }
  return values;
};

const parseIpv6 = (address: string): bigint | undefined => {
  const halves = address.split("::");
  if (halves.length > 2) return undefined;
  if (halves.length === 2 && halves[0]?.includes(".")) return undefined;
  const left = parseIpv6Side(halves[0] ?? "");
  const right = parseIpv6Side(halves[1] ?? "");
  if (!left || !right) return undefined;
  const omitted = 8 - left.length - right.length;
  if (
    omitted < 0 ||
    (halves.length === 1 && omitted !== 0) ||
    (halves.length === 2 && omitted === 0)
  ) {
    return undefined;
  }
  const words = [...left, ...Array<number>(omitted).fill(0), ...right];
  return words.reduce((value, word) => (value << 16n) | BigInt(word), 0n);
};

const networkKey = (cidr: string): string | undefined => {
  const parts = cidr.split("/");
  if (parts.length !== 2) return undefined;
  const [address, prefixText] = parts;
  if (address === undefined || !/^\d{1,3}$/.test(prefixText ?? "")) {
    return undefined;
  }
  const bits = address.includes(":") ? 128 : 32;
  const prefix = Number(prefixText);
  if (prefix < 0 || prefix > bits) return undefined;
  const value = bits === 128 ? parseIpv6(address) : parseIpv4(address);
  if (value === undefined) return undefined;
  const hostBits = BigInt(bits - prefix);
  const network = hostBits === 0n ? value : (value >> hostBits) << hostBits;
  return `${bits}/${prefix}/${network.toString(16)}`;
};

export const cidrEquals = (
  left: string | undefined,
  right: string | undefined,
): boolean => {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  const leftKey = networkKey(left);
  return leftKey !== undefined && leftKey === networkKey(right);
};
