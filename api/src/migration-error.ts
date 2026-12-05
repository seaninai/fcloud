interface DriverError {
  code?: unknown;
  errno?: unknown;
  sqlMessage?: unknown;
  sql?: unknown;
}

function normalizedEscapes(value: string): string {
  return value.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase());
}

function redactDriverText(value: string, mysqlUrl: string, sql?: string): string {
  const urlPassword = new URL(mysqlUrl).password;
  const decoded = decodeURIComponent(urlPassword);
  const passwords = new Set(
    [urlPassword, decoded, encodeURIComponent(decoded)].filter(Boolean).map(normalizedEscapes)
      .sort((a, b) => b.length - a.length),
  );
  const exactUrls = new Set([mysqlUrl, decodeURIComponent(mysqlUrl)].map(normalizedEscapes));

  const redactUrls = (input: string) => {
    let text = normalizedEscapes(input);
    for (const url of exactUrls) text = text.replaceAll(url, '[redacted URL]');
    for (const password of passwords) {
      if (/[\s"<>`]/.test(password)) text = text.replaceAll(`:${password}@`, ':[redacted]@');
    }
    return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"<>`]+/gi, '[redacted URL]');
  };

  let text = redactUrls(value);
  if (sql?.trim()) text = text.replaceAll(redactUrls(sql.trim()), '[redacted SQL]');
  for (const password of passwords) text = text.replaceAll(password, '[redacted]');
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, 1000);
}

export class MigrationError extends Error {
  constructor(message: string, driverError?: unknown, mysqlUrl?: string) {
    const details: string[] = [];
    if (mysqlUrl && typeof driverError === 'object' && driverError !== null) {
      const { code, errno, sqlMessage, sql } = driverError as DriverError;
      if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) {
        details.push(`code=${redactDriverText(code, mysqlUrl)}`);
      }
      if (typeof errno === 'number' && Number.isSafeInteger(errno)) details.push(`errno=${errno}`);
      if (typeof sqlMessage === 'string') {
        const safeMessage = redactDriverText(sqlMessage, mysqlUrl, typeof sql === 'string' ? sql : undefined);
        if (safeMessage) details.push(`sqlMessage=${safeMessage}`);
      }
    }
    super(details.length ? `${message} ${details.join(' ')}` : message);
  }
}
